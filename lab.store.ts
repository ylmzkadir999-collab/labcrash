// ═══════════════════════════════════════════════════════════════
// LabCrash — Zustand Store
// Single source of truth for lab state + multiplayer
// ═══════════════════════════════════════════════════════════════

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type {
  BeakerState, UserProgress, RoomState,
  ServerEvent, SafetyEvent, EngineResult,
} from "@labcrash/shared";
import {
  ATMOSPHERIC_KPA, MAX_EXPLOSIONS_BEFORE_SUSPEND, XP_PER_LEVEL
} from "@labcrash/shared";

// ─── Default beakers ─────────────────────────────────────────────

function defaultBeakers(): BeakerState[] {
  return ["A", "B", "C", "D"].map(id => ({
    id, label: `BEAKER ${id}`,
    chemicals: [], containerType: "open" as const,
    material: "glass" as const, volume: 250,
    temperature: 22, pressure: ATMOSPHERIC_KPA,
    gasMoles: 0, ph: 7, color: null, reacting: false,
  }));
}

// ─── Chat message ────────────────────────────────────────────────

export interface ChatMessage {
  userId: string;
  name: string;
  text: string;
  ts: number;
}

// ─── Store shape ─────────────────────────────────────────────────

export interface LabStore {
  // Auth
  uid: string | null;
  displayName: string | null;
  photoURL: string | null;
  setUser: (uid: string | null, name: string | null, photo: string | null) => void;

  // User progress (persisted)
  progress: UserProgress | null;
  setProgress: (p: UserProgress) => void;
  addXp: (amount: number) => void;
  updateSafety: (delta: number) => void;
  markReactionComplete: (id: string) => void;
  incrementExplosions: () => void;

  // Lab state
  beakers: BeakerState[];
  setBeakers: (b: BeakerState[]) => void;
  updateBeaker: (id: string, patch: Partial<BeakerState>) => void;
  resetBeaker: (id: string) => void;
  resetAllBeakers: () => void;

  // Chart history (last 30 data points per beaker)
  chartHistory: Record<string, { temp: number[]; pressure: number[]; ph: number[] }>;
  pushChartPoint: (beakerId: string, temp: number, pressure: number, ph: number) => void;

  // Suspended
  suspended: boolean;
  setSuspended: (v: boolean) => void;

  // Audio
  audioEnabled: boolean;
  toggleAudio: () => void;

  // Active result modal
  pendingResult: {
    engineResult: EngineResult;
    safetyEvents: SafetyEvent[];
    beakerId: string;
  } | null;
  setPendingResult: (r: LabStore["pendingResult"]) => void;
  clearPendingResult: () => void;

  // Multiplayer room
  room: RoomState | null;
  roomCode: string | null;
  isTeacher: boolean;
  chatMessages: ChatMessage[];
  classPaused: boolean;
  allowedChemicals: string[] | null;  // null = all allowed
  setRoom: (r: RoomState | null) => void;
  setRoomCode: (c: string | null) => void;
  setIsTeacher: (v: boolean) => void;
  handleServerEvent: (event: ServerEvent) => void;
  addChatMessage: (msg: ChatMessage) => void;

  // Session tracking
  sessionStartedAt: number | null;
  sessionReactions: string[];
  sessionXp: number;
  sessionExplosions: number;
  startSession: () => void;
  endSession: () => { reactions: string[]; xp: number; explosions: number; duration: number };
}

// ─── Store implementation ─────────────────────────────────────────

export const useLabStore = create<LabStore>()(
  persist(
    (set, get) => ({
      // ── Auth ──
      uid: null, displayName: null, photoURL: null,
      setUser: (uid, displayName, photoURL) => set({ uid, displayName, photoURL }),

      // ── Progress ──
      progress: null,
      setProgress: (progress) => set({ progress }),

      addXp: (amount) => set(s => {
        if (!s.progress) return {};
        const newXp    = s.progress.xp + amount;
        const newLevel = Math.floor(newXp / XP_PER_LEVEL) + 1;
        return {
          progress: { ...s.progress, xp: newXp, level: newLevel },
          sessionXp: s.sessionXp + amount,
        };
      }),

      updateSafety: (delta) => set(s => {
        if (!s.progress) return {};
        const newScore = Math.max(0, Math.min(100, s.progress.safetyScore + delta));
        const newExplosions = delta < 0 ? s.progress.explosionCount + 1 : s.progress.explosionCount;
        const suspended = newExplosions >= MAX_EXPLOSIONS_BEFORE_SUSPEND;
        return {
          progress:  { ...s.progress, safetyScore: newScore, explosionCount: newExplosions },
          suspended: suspended || s.suspended,
          sessionExplosions: delta < 0 ? s.sessionExplosions + 1 : s.sessionExplosions,
        };
      }),

      markReactionComplete: (id) => set(s => {
        if (!s.progress) return {};
        if (s.progress.completedReactions.includes(id)) return {};
        const updated = [...s.progress.completedReactions, id];
        return {
          progress: { ...s.progress, completedReactions: updated },
          sessionReactions: [...s.sessionReactions, id],
        };
      }),

      incrementExplosions: () => {
        const { updateSafety } = get();
        updateSafety(-25);
      },

      // ── Beakers ──
      beakers: defaultBeakers(),
      setBeakers: (beakers) => set({ beakers }),

      updateBeaker: (id, patch) => set(s => ({
        beakers: s.beakers.map(b => b.id === id ? { ...b, ...patch } : b),
      })),

      resetBeaker: (id) => set(s => ({
        beakers: s.beakers.map(b =>
          b.id === id
            ? { ...defaultBeakers().find(d => d.id === id)! }
            : b
        ),
      })),

      resetAllBeakers: () => set({ beakers: defaultBeakers() }),

      // ── Charts ──
      chartHistory: { A: { temp:[], pressure:[], ph:[] }, B: { temp:[], pressure:[], ph:[] }, C: { temp:[], pressure:[], ph:[] }, D: { temp:[], pressure:[], ph:[] } },

      pushChartPoint: (beakerId, temp, pressure, ph) => set(s => {
        const prev = s.chartHistory[beakerId] ?? { temp: [], pressure: [], ph: [] };
        const slice = (arr: number[]) => [...arr, 0].slice(-30);
        return {
          chartHistory: {
            ...s.chartHistory,
            [beakerId]: {
              temp:     [...prev.temp, temp].slice(-30),
              pressure: [...prev.pressure, pressure].slice(-30),
              ph:       [...prev.ph, ph].slice(-30),
            },
          },
        };
      }),

      // ── Misc ──
      suspended: false,
      setSuspended: (suspended) => set({ suspended }),
      audioEnabled: true,
      toggleAudio: () => set(s => ({ audioEnabled: !s.audioEnabled })),
      pendingResult: null,
      setPendingResult: (pendingResult) => set({ pendingResult }),
      clearPendingResult: () => set({ pendingResult: null }),

      // ── Room ──
      room: null, roomCode: null, isTeacher: false,
      chatMessages: [], classPaused: false, allowedChemicals: null,
      setRoom:      (room) => set({ room }),
      setRoomCode:  (roomCode) => set({ roomCode }),
      setIsTeacher: (isTeacher) => set({ isTeacher }),
      addChatMessage: (msg) => set(s => ({
        chatMessages: [...s.chatMessages.slice(-99), msg],
      })),

      handleServerEvent: (event: ServerEvent) => set(s => {
        switch (event.type) {
          case "ROOM_STATE":
            return { room: event.state };

          case "STUDENT_JOINED":
            if (!s.room) return {};
            return { room: { ...s.room, students: { ...s.room.students, [event.student.userId]: event.student } } };

          case "STUDENT_LEFT": {
            if (!s.room) return {};
            const { [event.userId]: _, ...rest } = s.room.students;
            return { room: { ...s.room, students: rest } };
          }

          case "STUDENT_UPDATE":
            if (!s.room || !s.room.students[event.userId]) return {};
            return {
              room: {
                ...s.room,
                students: {
                  ...s.room.students,
                  [event.userId]: { ...s.room.students[event.userId]!, ...event.patch },
                },
              },
            };

          case "LAB_UPDATE":
            if (!s.room) return {};
            return {
              room: {
                ...s.room,
                labStates: { ...s.room.labStates, [event.userId]: event.beakers },
              },
            };

          case "TEACHER_COMMAND":
            switch (event.command.action) {
              case "PAUSE_ALL":   return { classPaused: true };
              case "RESUME_ALL":  return { classPaused: false };
              case "RESET_STUDENT":
                if (event.command.userId === s.uid) {
                  return { beakers: defaultBeakers(), classPaused: false };
                }
                return {};
              case "LOCK_CHEMICALS":
                return { allowedChemicals: event.command.allowed };
              default: return {};
            }

          case "CHAT":
            return {
              chatMessages: [...s.chatMessages.slice(-99), {
                userId: event.userId, name: event.name,
                text: event.text, ts: event.ts,
              }],
            };

          default: return {};
        }
      }),

      // ── Session tracking ──
      sessionStartedAt: null,
      sessionReactions: [],
      sessionXp: 0,
      sessionExplosions: 0,

      startSession: () => set({
        sessionStartedAt: Date.now(),
        sessionReactions: [],
        sessionXp: 0,
        sessionExplosions: 0,
      }),

      endSession: () => {
        const s = get();
        const duration = s.sessionStartedAt ? Date.now() - s.sessionStartedAt : 0;
        const result = {
          reactions:  s.sessionReactions,
          xp:         s.sessionXp,
          explosions: s.sessionExplosions,
          duration,
        };
        set({ sessionStartedAt: null, sessionReactions: [], sessionXp: 0, sessionExplosions: 0 });
        return result;
      },
    }),

    {
      name:    "labcrash-store",
      storage: createJSONStorage(() =>
        typeof window !== "undefined" ? localStorage : { getItem: () => null, setItem: () => {}, removeItem: () => {} }
      ),
      partialize: (s) => ({
        progress:     s.progress,
        audioEnabled: s.audioEnabled,
        beakers:      s.beakers,
        chartHistory: s.chartHistory,
      }),
    }
  )
);
