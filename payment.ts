import { Router, type Request, type Response } from "express";
import Stripe from "stripe";
import admin from "firebase-admin";

const router = Router();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? "sk_test_placeholder", {
  apiVersion: "2025-02-24.acacia" as any,
});

const PLANS: Record<string, { name: string; features: string[] }> = {
  price_teacher_monthly: { name: "Teacher",  features: ["classroom", "ai_tutor", "history"] },
  price_school_monthly:  { name: "School",   features: ["classroom", "ai_tutor", "history", "admin", "analytics"] },
};

// POST /api/payment/checkout
router.post("/checkout", async (req: Request, res: Response) => {
  const { priceId } = req.body ?? {};
  const token = req.headers.authorization?.split("Bearer ")[1];
  if (!token) return res.status(401).json({ error: "Unauthorized" });

  let uid: string;
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    uid = decoded.uid;
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }

  if (!PLANS[priceId]) return res.status(400).json({ error: "Invalid price ID" });

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      success_url: `${process.env.WEB_URL}/dashboard?success=1`,
      cancel_url:  `${process.env.WEB_URL}/pricing`,
      metadata: { uid, priceId },
    });
    res.json({ url: session.url });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/payment/webhook
router.post("/webhook", async (req: Request, res: Response) => {
  const sig    = req.headers["stripe-signature"];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(500).json({ error: "Webhook secret missing" });

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig!, secret);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const { uid, priceId } = session.metadata ?? {};
    if (uid && priceId) {
      const plan = PLANS[priceId];
      await admin.firestore().collection("users").doc(uid).set({
        plan:           plan?.name ?? "Teacher",
        features:       plan?.features ?? [],
        subscriptionId: session.subscription,
        subscribedAt:   new Date().toISOString(),
      }, { merge: true });
    }
  }

  if (event.type === "customer.subscription.deleted") {
    const sub = event.data.object as Stripe.Subscription;
    const uid = sub.metadata?.uid;
    if (uid) {
      await admin.firestore().collection("users").doc(uid).set({
        plan: "free", features: [], subscriptionId: null,
      }, { merge: true });
    }
  }

  res.json({ received: true });
});

export default router;
