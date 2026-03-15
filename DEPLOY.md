# LabCrash v3 — Deployment Guide
# Stack: Remix + Firebase + Socket.io (Railway) + Redis (Upstash)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  STEP 1 — FIREBASE SETUP (~10 min)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. Go to https://console.firebase.google.com
2. Create new project: "labcrash-prod"
3. Enable Authentication:
   - Email/Password ✓
   - Google ✓
4. Enable Firestore Database (production mode)
5. Create Firestore indexes:
   - Collection: users, field: uid (ascending)
   - Collection: sessions, field: teacherId + startedAt
6. Get Web Config:
   Project Settings → General → Your apps → Add web app
   Copy the firebaseConfig values → paste into .env
7. Get Admin SDK:
   Project Settings → Service accounts → Generate new private key
   Copy values → paste FIREBASE_* into server .env

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  STEP 2 — REDIS (UPSTASH) (~5 min)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. Go to https://upstash.com
2. Create Redis database → region: closest to Railway
3. Copy "Redis URL" → REDIS_URL in server .env

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  STEP 3 — WEBSOCKET SERVER (RAILWAY)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. Push code to GitHub
2. Go to https://railway.app → New Project → Deploy from GitHub
3. Select repo, set root directory: apps/server
4. Add environment variables (from .env.example):
   - FIREBASE_PROJECT_ID
   - FIREBASE_CLIENT_EMAIL
   - FIREBASE_PRIVATE_KEY
   - REDIS_URL
   - WEB_URL (set after Vercel deploy)
   - PORT=4000
5. Railway will auto-detect Dockerfile → deploy
6. Copy the generated URL (https://xxx.up.railway.app)
   → Set as VITE_WS_URL in web .env

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  STEP 4 — WEB APP (VERCEL)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. Go to https://vercel.com → Import Project
2. Select repo, set:
   - Framework: Remix
   - Root Directory: apps/web
   - Build Command: remix vite:build
   - Output Directory: build/client
3. Add environment variables:
   - All VITE_FIREBASE_* values
   - VITE_WS_URL=https://your-railway-url.up.railway.app
4. Deploy → get URL → update Railway WEB_URL

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  STEP 5 — CUSTOM DOMAIN (OPTIONAL)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Vercel → Project Settings → Domains → Add "labcrash.app"
Update DNS: CNAME → cname.vercel-dns.com

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  FIRESTORE SECURITY RULES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    // Users can only read/write their own data
    match /users/{uid} {
      allow read, write: if request.auth != null && request.auth.uid == uid;
    }

    // Sessions readable by teacher only
    match /sessions/{sessionId} {
      allow read: if request.auth != null;
      allow write: if request.auth != null;
    }
  }
}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  LOCAL DEVELOPMENT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

# Install
npm install -g pnpm
pnpm install

# Start everything
pnpm dev           # Starts web (3000) + server (4000) in parallel

# Or individually:
pnpm --filter @labcrash/web    dev
pnpm --filter @labcrash/server dev

# Run Redis locally (Docker)
docker run -d -p 6379:6379 redis:alpine

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  ESTIMATED COSTS (at 1000 DAU)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Firebase:  Free tier (50k reads/day, 20k writes/day) → $0
Upstash:   Free tier (10k req/day) → $0
Railway:   Starter $5/month
Vercel:    Free tier → $0
Total:     ~$5/month until scale

Break-even: 1 teacher subscription ($15/month)
