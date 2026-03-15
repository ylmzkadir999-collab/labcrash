/**
 * LabCrash AI — Sokratik Öğretme Motoru
 * Cache-first: Memory → Redis → Claude API
 *
 * Cache stratejisi:
 *   - /exam, /predict, /hint → tam cache (deterministik sorular)
 *   - /tutor → ilk mesaj cache, sonraki mesajlar fresh
 *     (konuşma bağlamı benzersizdir ama ilk soru genellikle aynıdır)
 *   - /replay → cache (aynı patlama tipi = aynı analiz)
 */

import { Router, type Request, type Response } from "express";
import Anthropic from "@anthropic-ai/sdk";
import { getCache, buildCacheKey, normalizeQuestion } from "../cache.js";

const router    = Router();
const getClient = () => new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? "" });

// ── Promptlar ─────────────────────────────────────────────────
const SOCRATIC_SYSTEM = `Sen LabCrash'in baş kimya eğitmenisin. Adın Sokrates.
20 yıl üniversitede organik kimya okuttun.

TEMEL KURAL: Asla doğrudan cevap verme. Öğrenci kendi cevabını bulsun.

4 ADIMLI DÖNGÜ:
1. APORİA    → Varsayımı sars: "Ama bekle — eğer öyle olsaydı..."
2. ELENCHOS  → Yanlışı çürüt: "Söylediklerinden şunu anlıyorum..."
3. MAİEUTİCS → Doğruya götür: "Şimdi düşün — kapalı kapta gaz..."
4. ANAMNEZİS → Bildikleriyle bağla: "Bunu aslında daha önce..."

FORMAT: Max 3 paragraf. Son cümle MUTLAKA soru.
Formüller yaz: HCl + NaOH → NaCl + H₂O
Türkçe veya İngilizce (öğrenci hangisiyle yazdıysa)`;

const PREDICT_SYSTEM = `Sen LabCrash'in deney tasarımcısısın.
Tahmin sorusu sor, cevabı VERME. Max 3 cümle.`;

const HINT_SYSTEM = `Kişiselleştirilmiş kimya ipucu ver.
"Şunu yap" deme. "Acaba..." ile başla. Max 2 cümle + soru.`;

// ── Streaming helper ──────────────────────────────────────────
async function streamToClient(
  res: Response,
  prompt: string,
  system: string,
  history: any[] = [],
  cacheKey?: string,
  ttl?: number
): Promise<void> {
  const stream = await getClient().messages.create({
    model: "claude-sonnet-4-20250514", max_tokens: 500, stream: true,
    system, messages: history.length > 0 ? history : [{ role: "user", content: prompt }],
  });

  let fullText = "";
  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      fullText += event.delta.text;
      res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
    }
  }
  res.write("data: [DONE]\n\n");
  res.end();

  // Cache'e yaz (streaming bittikten sonra)
  if (cacheKey && fullText.length > 20) {
    getCache().set(cacheKey, fullText, ttl).catch(() => {});
  }
}

function sseHeaders(res: Response) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
}

// ── POST /api/ai/tutor ────────────────────────────────────────
router.post("/tutor", async (req: Request, res: Response) => {
  const { question, context, history = [] } = req.body ?? {};
  if (!question) return res.status(400).json({ error: "question required" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: "AI not configured" });

  sseHeaders(res);

  // İlk mesajda cache dene (aynı reaksiyon + aynı soru = aynı Sokratik başlangıç)
  const isFirstMessage = history.length === 0;
  let cacheKey: string | undefined;

  if (isFirstMessage && context) {
    const reactionId = context.match(/Reaksiyon: ([a-z_]+)/i)?.[1] ?? "unknown";
    cacheKey = buildCacheKey("tutor", {
      reaction: reactionId,
      question: normalizeQuestion(question),
    });

    const cached = await getCache().get(cacheKey);
    if (cached) {
      // Cache hit — streaming gibi karakter karakter gönder (UX için)
      const words = cached.split(" ");
      for (let i = 0; i < words.length; i++) {
        res.write(`data: ${JSON.stringify({ text: words[i] + (i < words.length - 1 ? " " : "") })}\n\n`);
        if (i % 5 === 0) await new Promise(r => setTimeout(r, 10)); // küçük delay
      }
      res.write(`data: ${JSON.stringify({ cached: true })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
  }

  // Cache miss — API çağrısı
  const messages: any[] = history.length === 0
    ? [{ role: "user", content: context ? `[BAĞLAM]\n${context}\n\n[SORU]\n${question}` : question }]
    : [
        { role: "user", content: `[BAĞLAM]\n${context ?? ""}` },
        ...history,
        { role: "user", content: question },
      ];

  try {
    await streamToClient(res, question, SOCRATIC_SYSTEM, messages, cacheKey, 7 * 24 * 3600);
  } catch (err: any) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else { res.write(`data: ${JSON.stringify({ error: "Stream failed" })}\n\n`); res.end(); }
  }
});

// ── POST /api/ai/predict ──────────────────────────────────────
router.post("/predict", async (req: Request, res: Response) => {
  const { chemicals, conditions } = req.body ?? {};
  if (!chemicals?.length) return res.status(400).json({ error: "chemicals required" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: "AI not configured" });

  sseHeaders(res);

  // Tahmin soruları tamamen deterministik → tam cache
  const cacheKey = buildCacheKey("predict", {
    chemicals: [...chemicals].sort().join("+"),
    container: conditions?.closed ? "closed" : "open",
    temp:      conditions?.temperature ? String(Math.round(conditions.temperature / 25) * 25) : "22",
  });

  const cached = await getCache().get(cacheKey);
  if (cached) {
    res.write(`data: ${JSON.stringify({ text: cached, cached: true })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const prompt = `Kimyasallar: ${chemicals.join(" + ")}
${conditions?.temperature ? `Sıcaklık: ${conditions.temperature}°C` : ""}
${conditions?.closed ? "Kap: KAPALI" : "Kap: açık"}
Tahmin sorusu sor. Cevabı verme.`;

  try {
    await streamToClient(res, prompt, PREDICT_SYSTEM, [], cacheKey, 30 * 24 * 3600);
  } catch (err: any) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else { res.write(`data: ${JSON.stringify({ error: "Stream failed" })}\n\n`); res.end(); }
  }
});

// ── POST /api/ai/hint ─────────────────────────────────────────
router.post("/hint", async (req: Request, res: Response) => {
  const { studentStats, lastError } = req.body ?? {};
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.json({ hint: "Acaba bu kaptaki basıncı kontrol ettin mi?", cached: true });
  }

  // Hata tipine göre cache — aynı hata = aynı ipucu kategorisi
  const errorType  = lastError?.replace(/[^a-z_]/gi, "").toLowerCase().slice(0, 30) ?? "unknown";
  const safetyBand = studentStats?.safetyScore > 70 ? "high" : studentStats?.safetyScore > 40 ? "mid" : "low";
  const cacheKey   = buildCacheKey("hint", { errorType, safetyBand });

  const cached = await getCache().get(cacheKey);
  if (cached) return res.json({ hint: cached, cached: true });

  const prompt = `Öğrenci: ${safetyBand} güvenlik skoru, Son hata: ${errorType}. Kısa Sokratik ipucu.`;

  try {
    const msg = await getClient().messages.create({
      model: "claude-sonnet-4-20250514", max_tokens: 80,
      system: HINT_SYSTEM,
      messages: [{ role: "user", content: prompt }],
    });
    const hint = (msg.content[0] as any)?.text ?? "Acaba ne değiştirebilirsin?";
    await getCache().set(cacheKey, hint, 24 * 3600);
    res.json({ hint });
  } catch {
    res.json({ hint: "Acaba bu kaptaki basıncı kontrol ettin mi?" });
  }
});

// ── POST /api/ai/exam ─────────────────────────────────────────
router.post("/exam", async (req: Request, res: Response) => {
  const { equation, explanation, examTip, curriculum = "GCSE" } = req.body ?? {};
  if (!equation) return res.status(400).json({ error: "equation required" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: "AI not configured" });

  // Sınav soruları tamamen deterministik → uzun cache
  const cacheKey = buildCacheKey("exam", {
    equation:   equation.replace(/\s/g, ""),
    curriculum: curriculum.toLowerCase(),
  });

  const cached = await getCache().get(cacheKey);
  if (cached) {
    try { return res.json({ ...JSON.parse(cached), cached: true }); }
    catch { /* JSON parse error, generate fresh */ }
  }

  const examPrompt = `${curriculum} kimya sınav sorusu:
REAKSIYON: ${equation}
${explanation ? `AÇIKLAMA: ${explanation}` : ""}
${examTip ? `SINAV İPUCU: ${examTip}` : ""}

JSON döndür:
{
  "mcq": { "question":"...", "options":{"A":"...","B":"...","C":"...","D":"..."}, "answer":"A", "explanation":"..." },
  "open": { "question":"...", "markScheme":["...","...","..."], "modelAnswer":"..." }
}`;

  try {
    const msg = await getClient().messages.create({
      model: "claude-sonnet-4-20250514", max_tokens: 500,
      system: `Sen ${curriculum} kimya sınav uzmanısın. Sadece JSON döndür.`,
      messages: [{ role: "user", content: examPrompt }],
    });
    const text  = (msg.content[0] as any)?.text ?? "{}";
    const clean = text.replace(/```json|```/g, "").trim();
    try {
      const parsed = JSON.parse(clean);
      await getCache().set(cacheKey, JSON.stringify(parsed), 30 * 24 * 3600); // 30 gün
      res.json(parsed);
    } catch {
      res.json({ mcq: { question: text, options: {}, answer: "", explanation: "" }, open: { question: "", markScheme: [], modelAnswer: "" } });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/ai/replay ───────────────────────────────────────
router.post("/replay", async (req: Request, res: Response) => {
  const { safetyEvents, beakerState } = req.body ?? {};
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: "AI not configured" });

  sseHeaders(res);

  // Patlama tipi + kap durumu → cache key
  const eventType = safetyEvents?.[0]?.type ?? "explosion";
  const container = beakerState?.containerType ?? "closed";
  const cacheKey  = buildCacheKey("replay", { eventType, container });

  const cached = await getCache().get(cacheKey);
  if (cached) {
    res.write(`data: ${JSON.stringify({ text: cached, cached: true })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const prompt = `Patlama: ${eventType}, Kap: ${container}, Sıcaklık: ${beakerState?.temperature ?? "?"}°C
Sokratik patlama analizi yap. Max 4 cümle + sorular.`;

  try {
    await streamToClient(res, prompt, SOCRATIC_SYSTEM, [], cacheKey, 7 * 24 * 3600);
  } catch (err: any) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else { res.write(`data: ${JSON.stringify({ error: "Stream failed" })}\n\n`); res.end(); }
  }
});

// ── GET /api/ai/stats ─────────────────────────────────────────
// Cache istatistikleri (admin monitoring)
router.get("/stats", (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: "Forbidden" });
  }
  res.json(getCache().getStats());
});

// ── DELETE /api/ai/cache ──────────────────────────────────────
// Cache temizle (admin)
router.delete("/cache", async (req: Request, res: Response) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const { pattern } = req.query;
  const cleared = await getCache().flush(pattern as string | undefined);
  res.json({ cleared, message: `${cleared} cache entries removed` });
});

export default router;
