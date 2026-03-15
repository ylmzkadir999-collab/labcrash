/**
 * LabCrash — 3 Katmanlı Cache Sistemi
 *
 * Katman 1: Memory (Map) — sıcak cache, anında
 * Katman 2: Redis — sunucular arası, kalıcı
 * Katman 3: Firestore — uzun vadeli, analytics
 *
 * Cache key stratejisi:
 *   ai:tutor:{reactionId}:{questionHash}   → Sokratik cevaplar
 *   ai:exam:{reactionId}:{curriculum}      → Sınav soruları
 *   ai:hint:{errorType}                    → Genel ipuçları
 *   ai:predict:{chemA}_{chemB}_{container} → Tahmin soruları
 *
 * TTL:
 *   Memory → 5 dk  (sık sorgulananlar sıcak kalır)
 *   Redis  → 7 gün (aynı reaksiyon soruları uzun süre geçerli)
 *   Firestore → kalıcı (hit sayısı ve analytics)
 */

import { createClient } from "redis";
import admin from "firebase-admin";
import crypto from "crypto";

// ── Config ────────────────────────────────────────────────────
const MEMORY_TTL_MS  = 5 * 60 * 1000;        // 5 dakika
const REDIS_TTL_SEC  = 7 * 24 * 60 * 60;     // 7 gün
const MAX_MEMORY_SIZE = 500;                  // max 500 entry memory'de

// ── Types ─────────────────────────────────────────────────────
interface CacheEntry {
  value:     string;
  expiresAt: number;
  hits:      number;
}

interface CacheStats {
  memoryHits:    number;
  redisHits:     number;
  misses:        number;
  totalRequests: number;
}

// ── Memory Cache (L1) ─────────────────────────────────────────
const memoryCache = new Map<string, CacheEntry>();
const stats: CacheStats = { memoryHits: 0, redisHits: 0, misses: 0, totalRequests: 0 };

function memoryGet(key: string): string | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { memoryCache.delete(key); return null; }
  entry.hits++;
  return entry.value;
}

function memorySet(key: string, value: string): void {
  // LRU benzeri: boyut aşılınca en az kullanılanı sil
  if (memoryCache.size >= MAX_MEMORY_SIZE) {
    let minHits = Infinity;
    let minKey  = "";
    for (const [k, v] of memoryCache) {
      if (v.hits < minHits) { minHits = v.hits; minKey = k; }
    }
    if (minKey) memoryCache.delete(minKey);
  }
  memoryCache.set(key, { value, expiresAt: Date.now() + MEMORY_TTL_MS, hits: 1 });
}

// ── Cache Key Builder ─────────────────────────────────────────
export function buildCacheKey(
  type:    "tutor" | "exam" | "hint" | "predict" | "replay",
  params:  Record<string, string>
): string {
  // Soruyu normalize et — küçük harf, boşluk temizle, hash al
  const normalized = Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v.toLowerCase().trim().replace(/\s+/g, " ")}`)
    .join("|");

  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `ai:${type}:${hash}`;
}

// ── Ana Cache Sınıfı ──────────────────────────────────────────
export class AICache {
  private redis: ReturnType<typeof createClient>;
  private ready = false;

  constructor(redisClient: ReturnType<typeof createClient>) {
    this.redis = redisClient;
    this.ready = true;
  }

  // ── GET: L1 Memory → L2 Redis ────────────────────────────────
  async get(key: string): Promise<string | null> {
    stats.totalRequests++;

    // L1: Memory
    const memVal = memoryGet(key);
    if (memVal) {
      stats.memoryHits++;
      return memVal;
    }

    // L2: Redis
    if (this.ready) {
      try {
        const redisVal = await this.redis.get(key);
        if (redisVal) {
          stats.redisHits++;
          memorySet(key, redisVal);           // L1'e yükle
          this.incrementHitCount(key);        // async, non-blocking
          return redisVal;
        }
      } catch { /* Redis bozulsa da devam et */ }
    }

    stats.misses++;
    return null;
  }

  // ── SET: L1 Memory + L2 Redis ────────────────────────────────
  async set(key: string, value: string, ttlOverride?: number): Promise<void> {
    memorySet(key, value);

    if (this.ready) {
      try {
        await this.redis.setEx(key, ttlOverride ?? REDIS_TTL_SEC, value);
      } catch { /* Redis bozulsa da devam et */ }
    }
  }

  // ── Hit sayısını Firestore'da artır (analytics) ───────────────
  private incrementHitCount(key: string): void {
    const shortKey = key.split(":").slice(0, 3).join(":");
    admin.firestore()
      .collection("cache_analytics")
      .doc(shortKey)
      .set({ hits: admin.firestore.FieldValue.increment(1), key }, { merge: true })
      .catch(() => {});
  }

  // ── Cache istatistikleri ──────────────────────────────────────
  getStats() {
    const hitRate = stats.totalRequests > 0
      ? ((stats.memoryHits + stats.redisHits) / stats.totalRequests * 100).toFixed(1)
      : "0.0";

    return {
      ...stats,
      hitRate:     `${hitRate}%`,
      memorySize:  memoryCache.size,
      savedApiCalls: stats.memoryHits + stats.redisHits,
    };
  }

  // ── Cache'i temizle (admin endpoint) ─────────────────────────
  async flush(pattern?: string): Promise<number> {
    let cleared = 0;

    // Memory
    if (!pattern) {
      cleared = memoryCache.size;
      memoryCache.clear();
    } else {
      for (const key of memoryCache.keys()) {
        if (key.includes(pattern)) { memoryCache.delete(key); cleared++; }
      }
    }

    // Redis
    if (this.ready) {
      try {
        const keys = await this.redis.keys(pattern ? `ai:*${pattern}*` : "ai:*");
        if (keys.length > 0) {
          await this.redis.del(keys);
          cleared += keys.length;
        }
      } catch {}
    }

    return cleared;
  }
}

// Singleton — server başlarken bir kez oluşturulur
let _cache: AICache | null = null;

export function initCache(redis: ReturnType<typeof createClient>): AICache {
  _cache = new AICache(redis);
  return _cache;
}

export function getCache(): AICache {
  if (!_cache) throw new Error("Cache not initialized. Call initCache() first.");
  return _cache;
}

// ── Soru normalizasyonu ───────────────────────────────────────
// "neden patladı?" = "Neden PATLADI?" = "neden patladı" → aynı cache key
export function normalizeQuestion(q: string): string {
  return q
    .toLowerCase()
    .trim()
    .replace(/[?!.,;]/g, "")           // noktalama kaldır
    .replace(/\s+/g, " ")              // çoklu boşluk
    .replace(/^(why|what|how|neden|nasıl|ne)\s+/i, ""); // soru kelimesi kaldır
}
