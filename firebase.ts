// ═══════════════════════════════════════════════════════════════
// Firebase config + auth helpers
// ═══════════════════════════════════════════════════════════════

import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile,
  type User,
} from "firebase/auth";
import {
  getFirestore,
  doc,
  setDoc,
  getDoc,
  updateDoc,
  serverTimestamp,
  type Firestore,
} from "firebase/firestore";
import type { UserProgress } from "@labcrash/shared";

// ─── Config (from env) ────────────────────────────────────────────
const firebaseConfig = {
  apiKey:            import.meta.env["VITE_FIREBASE_API_KEY"],
  authDomain:        import.meta.env["VITE_FIREBASE_AUTH_DOMAIN"],
  projectId:         import.meta.env["VITE_FIREBASE_PROJECT_ID"],
  storageBucket:     import.meta.env["VITE_FIREBASE_STORAGE_BUCKET"],
  messagingSenderId: import.meta.env["VITE_FIREBASE_MESSAGING_SENDER_ID"],
  appId:             import.meta.env["VITE_FIREBASE_APP_ID"],
};

// ─── Singleton init ───────────────────────────────────────────────
let app: FirebaseApp;
if (!getApps().length) {
  app = initializeApp(firebaseConfig);
} else {
  app = getApps()[0]!;
}

export const auth = getAuth(app);
export const db   = getFirestore(app);

// ─── Auth ─────────────────────────────────────────────────────────

export async function signInWithGoogle(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const result = await signInWithPopup(auth, provider);
  await ensureUserProfile(result.user);
  return result.user;
}

export async function signUpWithEmail(
  email: string, password: string, displayName: string
): Promise<User> {
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  await updateProfile(cred.user, { displayName });
  await ensureUserProfile(cred.user);
  return cred.user;
}

export async function signInWithEmail(email: string, password: string): Promise<User> {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  return cred.user;
}

export async function logOut(): Promise<void> {
  await signOut(auth);
}

export function onAuthChange(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function getIdToken(): Promise<string | null> {
  return auth.currentUser?.getIdToken() ?? null;
}

// ─── User Profile (Firestore) ─────────────────────────────────────

async function ensureUserProfile(user: User): Promise<void> {
  const ref = doc(db, "users", user.uid);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    const profile: Omit<UserProgress, "uid"> & { createdAt: any } = {
      xp:                  0,
      level:               1,
      safetyScore:         100,
      completedReactions:  [],
      explosionCount:      0,
      totalExperiments:    0,
      achievements:        [],
      lastActive:          Date.now(),
      createdAt:           serverTimestamp(),
    };
    await setDoc(ref, profile);
  }
}

export async function getUserProgress(uid: string): Promise<UserProgress | null> {
  const snap = await getDoc(doc(db, "users", uid));
  if (!snap.exists()) return null;
  return { uid, ...(snap.data() as Omit<UserProgress, "uid">) };
}

export async function updateUserProgress(
  uid: string,
  patch: Partial<Omit<UserProgress, "uid">>
): Promise<void> {
  await updateDoc(doc(db, "users", uid), {
    ...patch,
    lastActive: Date.now(),
  });
}

export async function saveLabSession(uid: string, sessionData: {
  roomId?: string;
  reactionsCompleted: string[];
  xpEarned: number;
  safetyDelta: number;
  explosions: number;
  duration: number;
}): Promise<void> {
  // Update user aggregate stats
  const progress = await getUserProgress(uid);
  if (!progress) return;

  const newCompleted = [
    ...new Set([...progress.completedReactions, ...sessionData.reactionsCompleted])
  ];

  await updateUserProgress(uid, {
    xp:                 progress.xp + sessionData.xpEarned,
    level:              Math.floor((progress.xp + sessionData.xpEarned) / 300) + 1,
    safetyScore:        Math.max(0, Math.min(100, progress.safetyScore + sessionData.safetyDelta)),
    completedReactions: newCompleted,
    explosionCount:     progress.explosionCount + sessionData.explosions,
    totalExperiments:   progress.totalExperiments + 1,
  });
}
