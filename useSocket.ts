// ═══════════════════════════════════════════════════════════════
// useSocket — Socket.io client hook
// Auto-reconnect, throttled lab sync, event handling
// ═══════════════════════════════════════════════════════════════

import { useEffect, useRef, useCallback } from "react";
import { io, type Socket } from "socket.io-client";
import { useLabStore } from "~/store/lab.store";
import { getIdToken } from "~/lib/firebase";
import type { BeakerState, ClientEvent, ServerEvent } from "@labcrash/shared";
import { LAB_SYNC_THROTTLE_MS } from "@labcrash/shared";

const WS_URL = typeof window !== "undefined"
  ? (import.meta.env["VITE_WS_URL"] ?? "http://localhost:4000")
  : "";

// ─── Throttle helper ──────────────────────────────────────────────
function throttle<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let last = 0;
  return ((...args: any[]) => {
    const now = Date.now();
    if (now - last >= ms) { last = now; fn(...args); }
  }) as T;
}

// ─── Hook ─────────────────────────────────────────────────────────

export function useSocket() {
  const socketRef = useRef<Socket | null>(null);
  const { handleServerEvent, uid, setRoom, setRoomCode } = useLabStore();

  // Connect on mount
  useEffect(() => {
    if (!WS_URL || socketRef.current) return;

    const socket = io(WS_URL, {
      transports:  ["websocket", "polling"],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30000,
      timeout: 10000,
    });

    socket.on("connect", () => {
      console.log("✅ WS connected:", socket.id);
    });

    socket.on("disconnect", (reason) => {
      console.warn("⚡ WS disconnected:", reason);
    });

    socket.on("connect_error", (err) => {
      console.error("❌ WS error:", err.message);
    });

    socket.on("event", (event: ServerEvent) => {
      handleServerEvent(event);
    });

    socket.on("room_created", (data: { roomId: string; code: string }) => {
      setRoomCode(data.code);
      console.log("🏫 Room created:", data.code);
    });

    socket.on("error", (data: { message: string }) => {
      console.error("WS server error:", data.message);
    });

    socketRef.current = socket;
    return () => { socket.disconnect(); socketRef.current = null; };
  }, [handleServerEvent, setRoomCode]);

  // ── Actions ──────────────────────────────────────────────────────

  const createRoom = useCallback(async (className: string, teacherName: string) => {
    const token = await getIdToken();
    if (!token || !socketRef.current) return;
    socketRef.current.emit("create_room", { token, className, teacherName });
  }, []);

  const joinRoom = useCallback(async (code: string, name: string, photoURL: string | null) => {
    const token = await getIdToken();
    if (!token || !socketRef.current) return;
    socketRef.current.emit("join_room", { token, code: code.toUpperCase(), name, photoURL });
  }, []);

  const leaveRoom = useCallback(() => {
    if (!socketRef.current) return;
    socketRef.current.emit("leave_room");
    setRoom(null);
    setRoomCode(null);
  }, [setRoom, setRoomCode]);

  // Throttled lab sync
  const syncLab = useCallback(
    throttle((beakers: BeakerState[]) => {
      socketRef.current?.emit("lab_action", beakers);
    }, LAB_SYNC_THROTTLE_MS),
    []
  );

  const emitReactionEvent = useCallback((data: {
    engineResult: any;
    safetyEvents: any[];
    xpEarned: number;
    safetyDelta: number;
    reactionId?: string;
    isExplosion: boolean;
  }) => {
    socketRef.current?.emit("reaction_event", data);
  }, []);

  const sendTeacherCommand = useCallback((command: any) => {
    socketRef.current?.emit("teacher_command", command);
  }, []);

  const sendChat = useCallback((text: string) => {
    socketRef.current?.emit("chat_message", text);
  }, []);

  return {
    socket:             socketRef.current,
    isConnected:        socketRef.current?.connected ?? false,
    createRoom,
    joinRoom,
    leaveRoom,
    syncLab,
    emitReactionEvent,
    sendTeacherCommand,
    sendChat,
  };
}
