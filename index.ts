// LabCrash WebSocket + API Server v4
// Socket.io + Redis + Firebase Admin + Claude AI + Stripe

import { createServer } from "http";
import { Server, Socket } from "socket.io";
import { createClient } from "redis";
import admin from "firebase-admin";
import express from "express";
import cors from "cors";
import aiRoutes      from "./routes/ai.js";
import { initCache }  from "./cache.js";
import paymentRoutes from "./routes/payment.js";
import type {
  RoomState, StudentState, ServerEvent,
  TeacherCommand, SessionSummary, BeakerState,
} from "@labcrash/shared";

// ── Firebase Admin ────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert({
    projectId:   process.env["FIREBASE_PROJECT_ID"]!,
    clientEmail: process.env["FIREBASE_CLIENT_EMAIL"]!,
    privateKey:  process.env["FIREBASE_PRIVATE_KEY"]!.replace(/\\n/g, "\n"),
  }),
});

// ── Redis ─────────────────────────────────────────────────────
const redis    = createClient({ url: process.env["REDIS_URL"] ?? "redis://localhost:6379" });
const redisSub = redis.duplicate();
await redis.connect();
await redisSub.connect();
console.log("✅ Redis connected");

// Cache sistemi başlat
const cache = initCache(redis);
console.log("✅ AI Cache initialized");

// ── Limitler ──────────────────────────────────────────────────
const MAX_STUDENTS_PER_ROOM = 35;   // Gerçek sınıf büyüklüğü
const MAX_ROOMS_PER_TEACHER = 3;    // Aynı anda açık oda
const ROOM_TTL              = 60 * 60 * 24; // 24 saat

// ── Rate limiting (AI abuse önleme) ──────────────────────────
const aiRequestCounts = new Map<string, { count: number; resetAt: number }>();
const AI_RATE_LIMIT   = 30;  // kullanıcı başı / dakika

function checkAiRateLimit(uid: string): boolean {
  const now   = Date.now();
  const entry = aiRequestCounts.get(uid);
  if (!entry || now > entry.resetAt) {
    aiRequestCounts.set(uid, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= AI_RATE_LIMIT) return false;
  entry.count++;
  return true;
}

// ── Analytics event logger ────────────────────────────────────
async function logEvent(event: {
  type: "reaction_completed" | "explosion" | "ai_hint_used" | "experiment_reset"
      | "room_created" | "student_joined" | "session_ended";
  userId?: string;
  roomId?: string;
  meta?: Record<string, unknown>;
}) {
  try {
    await admin.firestore().collection("analytics").add({
      ...event,
      ts: Date.now(),
      date: new Date().toISOString().split("T")[0],
    });
  } catch { /* analytics failure never crashes the app */ }
}

// ── Express (REST API) ────────────────────────────────────────
const app = express();
const isProd = process.env.NODE_ENV === "production";

app.use(cors({
  origin: process.env["WEB_URL"] ?? "http://localhost:3000",
  credentials: true,
}));
app.use("/api/payment/webhook", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "2mb" }));

// AI rate limit middleware
app.use("/api/ai", async (req, res, next) => {
  const token = req.headers.authorization?.split("Bearer ")[1];
  if (!token) return next(); // auth'suz istekler ai route'da reddedilir

  try {
    const decoded = await admin.auth().verifyIdToken(token);
    if (!checkAiRateLimit(decoded.uid)) {
      return res.status(429).json({
        error: "Too many AI requests. Wait 1 minute.",
        retryAfter: 60,
      });
    }
    (req as any).uid = decoded.uid;
    next();
  } catch {
    next();
  }
});

app.use("/api/ai",      aiRoutes);
app.use("/api/payment", paymentRoutes);
app.get("/health", (_, res) => res.json({
  status: "ok", service: "LabCrash v4", ts: Date.now(),
  limits: { maxStudentsPerRoom: MAX_STUDENTS_PER_ROOM },
}));

// ── HTTP + Socket.io ──────────────────────────────────────────
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: process.env["WEB_URL"] ?? "http://localhost:3000",
    methods: ["GET", "POST"], credentials: true,
  },
  transports: ["websocket", "polling"],
  // Connection limitleri
  maxHttpBufferSize: 1e5,  // 100KB max payload
  pingTimeout: 20000,
  pingInterval: 25000,
});

// ── Redis Keys ────────────────────────────────────────────────
const ROOM_KEY  = (id: string) => `room:state:${id}`;
const USER_ROOM = (uid: string) => `user:room:${uid}`;

async function getRoom(id: string): Promise<RoomState | null> {
  const raw = await redis.get(ROOM_KEY(id));
  return raw ? JSON.parse(raw) : null;
}
async function saveRoom(room: RoomState) {
  await redis.setEx(ROOM_KEY(room.roomId), ROOM_TTL, JSON.stringify(room));
}
async function broadcastRoom(roomId: string, event: ServerEvent) {
  io.to(roomId).emit("event", event);
}
function generateCode() {
  return Math.random().toString(36).slice(2, 6).toUpperCase();
}
function makeLeaderboard(room: RoomState) {
  return Object.values(room.students)
    .sort((a, b) => b.xp - a.xp).slice(0, 20)
    .map(s => ({ userId: s.userId, name: s.name, xp: s.xp, safetyScore: s.safetyScore }));
}
async function verifyToken(token: string) {
  try { return await admin.auth().verifyIdToken(token); }
  catch { return null; }
}
function createDefaultBeakers(): BeakerState[] {
  return ["A","B","C","D"].map(id => ({
    id, label: `BEAKER ${id}`,
    chemicals: [], containerType: "open" as const,
    material: "glass" as const, volume: 250,
    temperature: 22, pressure: 101.325,
    gasMoles: 0, ph: 7, color: null, reacting: false,
  }));
}

// ── Socket Handlers ───────────────────────────────────────────
io.on("connection", (socket: Socket) => {
  let currentRoomId: string | null = null;
  let currentUserId: string | null = null;
  let isTeacher = false;

  // ── Create Room ──
  socket.on("create_room", async (data: {
    token: string; className: string; teacherName: string;
  }) => {
    const decoded = await verifyToken(data.token);
    if (!decoded) { socket.emit("error", { message: "Unauthorized" }); return; }

    // Öğretmenin açık oda sayısını kontrol et
    const existingKeys = await redis.keys("room:state:*");
    let teacherRoomCount = 0;
    for (const key of existingKeys) {
      const raw = await redis.get(key);
      if (!raw) continue;
      const r = JSON.parse(raw) as RoomState;
      if (r.teacherId === decoded.uid && r.status !== "ended") teacherRoomCount++;
    }
    if (teacherRoomCount >= MAX_ROOMS_PER_TEACHER) {
      socket.emit("error", { message: `Max ${MAX_ROOMS_PER_TEACHER} active rooms allowed. End an existing session first.` });
      return;
    }

    const roomId = `room_${Date.now()}_${Math.random().toString(36).slice(2,7)}`;
    const code   = generateCode();
    const room: RoomState = {
      roomId, code,
      teacherId: decoded.uid, teacherName: data.teacherName,
      className: data.className, status: "lobby",
      students: {}, labStates: {}, createdAt: Date.now(),
    };
    await saveRoom(room);
    await redis.setEx(USER_ROOM(decoded.uid), ROOM_TTL, roomId);
    socket.join(roomId);
    currentRoomId = roomId; currentUserId = decoded.uid; isTeacher = true;
    socket.emit("room_created", { roomId, code });

    await logEvent({ type: "room_created", userId: decoded.uid, roomId, meta: { className: data.className } });
    console.log(`🏫 Room created: ${code} by ${data.teacherName}`);
  });

  // ── Join Room ──
  socket.on("join_room", async (data: {
    token: string; code: string; name: string; photoURL: string | null;
  }) => {
    const decoded = await verifyToken(data.token);
    if (!decoded) { socket.emit("error", { message: "Unauthorized" }); return; }

    const keys = await redis.keys("room:state:*");
    let targetRoom: RoomState | null = null;
    for (const key of keys) {
      const raw = await redis.get(key);
      if (!raw) continue;
      const r = JSON.parse(raw) as RoomState;
      if (r.code === data.code.toUpperCase()) { targetRoom = r; break; }
    }

    if (!targetRoom) { socket.emit("error", { message: "Room not found" }); return; }
    if (targetRoom.status === "ended") { socket.emit("error", { message: "Session has ended" }); return; }

    // ✅ Öğrenci limit kontrolü
    const studentCount = Object.keys(targetRoom.students).length;
    if (studentCount >= MAX_STUDENTS_PER_ROOM) {
      socket.emit("error", {
        message: `Room is full (max ${MAX_STUDENTS_PER_ROOM} students). Ask your teacher to create a new room.`
      });
      return;
    }

    const student: StudentState = {
      userId: decoded.uid, name: data.name, photoURL: data.photoURL,
      xp: 0, safetyScore: 100, level: 1, status: "idle",
      completedReactions: [], explosionCount: 0, lastSeen: Date.now(),
    };
    targetRoom.students[decoded.uid] = student;
    targetRoom.labStates[decoded.uid] = createDefaultBeakers();
    await saveRoom(targetRoom);
    await redis.setEx(USER_ROOM(decoded.uid), ROOM_TTL, targetRoom.roomId);

    socket.join(targetRoom.roomId);
    currentRoomId = targetRoom.roomId; currentUserId = decoded.uid; isTeacher = false;
    socket.emit("event", { type: "ROOM_STATE", state: targetRoom });
    await broadcastRoom(targetRoom.roomId, { type: "STUDENT_JOINED", student });

    await logEvent({ type: "student_joined", userId: decoded.uid, roomId: targetRoom.roomId });
    console.log(`👨‍🎓 ${data.name} joined ${targetRoom.code} (${studentCount + 1}/${MAX_STUDENTS_PER_ROOM})`);
  });

  // ── Lab Action ──
  socket.on("lab_action", async (beakers: BeakerState[]) => {
    if (!currentRoomId || !currentUserId) return;
    const room = await getRoom(currentRoomId);
    if (!room) return;
    room.labStates[currentUserId] = beakers;
    room.students[currentUserId]!.lastSeen = Date.now();
    room.students[currentUserId]!.status = "working";
    await saveRoom(room);
    await broadcastRoom(currentRoomId, { type: "LAB_UPDATE", userId: currentUserId, beakers });
  });

  // ── Reaction Event ──
  socket.on("reaction_event", async (data: any) => {
    if (!currentRoomId || !currentUserId) return;
    const room = await getRoom(currentRoomId);
    if (!room || !room.students[currentUserId]) return;
    const s = room.students[currentUserId]!;
    s.xp = Math.max(0, s.xp + data.xpEarned);
    s.safetyScore = Math.max(0, Math.min(100, s.safetyScore + data.safetyDelta));
    s.level = Math.floor(s.xp / 300) + 1;
    s.lastSeen = Date.now();
    if (data.isExplosion) { s.explosionCount++; s.status = "exploded"; }
    if (data.reactionId && !s.completedReactions.includes(data.reactionId)) {
      s.completedReactions.push(data.reactionId);
    }
    await saveRoom(room);
    await broadcastRoom(currentRoomId, {
      type: "STUDENT_UPDATE", userId: currentUserId,
      patch: { xp: s.xp, safetyScore: s.safetyScore, level: s.level, status: s.status, completedReactions: s.completedReactions, explosionCount: s.explosionCount },
    });

    // Analytics
    if (data.isExplosion) {
      await logEvent({ type: "explosion", userId: currentUserId, roomId: currentRoomId, meta: { reactionId: data.reactionId } });
    } else if (data.reactionId) {
      await logEvent({ type: "reaction_completed", userId: currentUserId, roomId: currentRoomId, meta: { reactionId: data.reactionId, xp: data.xpEarned } });
    }
  });

  // ── Teacher Command ──
  socket.on("teacher_command", async (command: TeacherCommand) => {
    if (!currentRoomId || !isTeacher) { socket.emit("error", { message: "Teacher only" }); return; }
    const room = await getRoom(currentRoomId);
    if (!room) return;
    switch (command.action) {
      case "PAUSE_ALL":  room.status = "paused"; break;
      case "RESUME_ALL": room.status = "active"; break;
      case "RESET_STUDENT":
        if (room.labStates[command.userId]) {
          room.labStates[command.userId] = createDefaultBeakers();
          room.students[command.userId]!.status = "idle";
          await logEvent({ type: "experiment_reset", userId: command.userId, roomId: currentRoomId });
        }
        break;
      case "END_SESSION": {
        room.status = "ended";
        const sts = Object.values(room.students);
        const summary: SessionSummary = {
          sessionId: room.roomId, startedAt: room.createdAt, endedAt: Date.now(),
          studentCount: sts.length,
          topStudent: sts.sort((a,b)=>b.xp-a.xp)[0] ? { name: sts[0]!.name, xp: sts[0]!.xp } : null,
          avgSafetyScore: sts.length ? sts.reduce((s,x)=>s+x.safetyScore,0)/sts.length : 0,
          totalReactionsCompleted: sts.reduce((s,x)=>s+x.completedReactions.length,0),
          totalExplosions: sts.reduce((s,x)=>s+x.explosionCount,0),
          reactionsDiscovered: [...new Set(sts.flatMap(x=>x.completedReactions))],
        };
        await saveRoom(room);
        await broadcastRoom(currentRoomId, { type: "ROOM_ENDED", summary });
        await logEvent({ type: "session_ended", userId: currentUserId!, roomId: currentRoomId, meta: { studentCount: sts.length, totalExplosions: summary.totalExplosions } });
        return;
      }
    }
    await saveRoom(room);
    await broadcastRoom(currentRoomId, { type: "TEACHER_COMMAND", command });
  });

  // ── Chat ──
  socket.on("chat_message", async (text: string) => {
    if (!currentRoomId || !currentUserId) return;
    const room = await getRoom(currentRoomId);
    if (!room || !room.students[currentUserId]) return;
    const s = room.students[currentUserId]!;
    // Max mesaj uzunluğu
    const safeText = String(text).slice(0, 300);
    await broadcastRoom(currentRoomId, { type: "CHAT", userId: currentUserId, name: s.name, text: safeText, ts: Date.now() });
  });

  // ── Disconnect ──
  socket.on("disconnect", async () => {
    if (!currentRoomId || !currentUserId) return;
    const room = await getRoom(currentRoomId);
    if (!room || !room.students[currentUserId]) return;
    room.students[currentUserId]!.lastSeen = Date.now();
    await saveRoom(room);
    await broadcastRoom(currentRoomId, { type: "STUDENT_UPDATE", userId: currentUserId, patch: { lastSeen: Date.now() } });
  });
});

// ── Leaderboard ticker ────────────────────────────────────────
setInterval(async () => {
  const keys = await redis.keys("room:state:*");
  for (const key of keys) {
    const raw = await redis.get(key);
    if (!raw) continue;
    const room = JSON.parse(raw) as RoomState;
    if (room.status !== "active") continue;
    io.to(room.roomId).emit("event", { type: "LEADERBOARD", rankings: makeLeaderboard(room) });
  }
}, 5000);

// ── Start ─────────────────────────────────────────────────────
const PORT = Number(process.env["PORT"] ?? 4000);
httpServer.listen(PORT, () => {
  console.log(`\n🚀 LabCrash Server v4`);
  console.log(`   Port:    ${PORT}`);
  console.log(`   Limits:  max ${MAX_STUDENTS_PER_ROOM} students/room, ${MAX_ROOMS_PER_TEACHER} rooms/teacher`);
  console.log(`   Redis:   ${process.env["REDIS_URL"] ?? "redis://localhost:6379"}`);
  console.log(`   Web:     ${process.env["WEB_URL"] ?? "http://localhost:3000"}\n`);
});
