import { handle } from "../lib/http";
import { activatePlan } from "../lib/billing";
import { Request, Response } from "express";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma";

/**
 * Paystack webhook — ported from the old Firebase Cloud Function
 * (functions/index.js:paystackWebhook) to write straight to Postgres
 * instead of Firestore, since Postgres is now the single source of truth
 * for users, payments, and payment claims.
 *
 * Configure in the Paystack dashboard as:
 *   https://<your-railway-domain>/api/v1/payments/webhook/paystack
 *
 * Requires PAYSTACK_SECRET_KEY to be set in the API's environment.
 */

function getPaystackSecret() {
  return process.env.PAYSTACK_SECRET_KEY || "";
}

function verifyPaystackSignature(rawBody: Buffer | undefined, signature: unknown, secret: string) {
  if (!secret || !signature || !rawBody) return false;
  const hash = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
  try {
    const a = Buffer.from(hash, "utf8");
    const b = Buffer.from(String(signature), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export const paystackWebhook = handle(async (req: Request, res: Response) => {
  if (req.method !== "POST") {
    res.status(405).send("Method Not Allowed");
    return;
  }

  const secret = getPaystackSecret();
  if (!secret) {
    console.error("PAYSTACK_SECRET_KEY not configured");
    res.status(500).send("Server misconfigured");
    return;
  }

  const signature = req.headers["x-paystack-signature"];
  const rawBody = (req as any).rawBody as Buffer | undefined;
  if (!verifyPaystackSignature(rawBody, signature, secret)) {
    console.warn("Invalid Paystack signature");
    res.status(401).send("Invalid signature");
    return;
  }

  const event = req.body || {};
  const eventType = event.event;
  const data = event.data || {};

  // Subscription creation is not proof that a charge was paid.
  if (eventType !== "charge.success") {
    res.status(200).json({ received: true, handled: false, event: eventType });
    return;
  }
  const reference = typeof data.reference === "string" ? data.reference : "";
  const existing = reference ? await prisma.payment.findUnique({ where: { reference } }) : null;
  // Only server-created checkouts carry trusted price, owner, plan and duration.
  if (!existing || !existing.userId) {
    res.status(400).json({ received: true, error: "Unknown checkout reference" });
    return;
  }
  const eventUserId = String(data.metadata?.userId || "");
  if (eventUserId && existing.userId !== eventUserId) {
    res.status(400).json({ received: true, error: "Payment account mismatch" });
    return;
  }
  const email = String(data.customer?.email || "");
  const userId = existing.userId;
  const planId = existing.plan || "annual";
  const amount = typeof data.amount === "number" ? data.amount / 100 : null;

  try {
    if (!Number.isSafeInteger(data.amount) || data.amount <= 0 || data.amount !== Number(existing.amount || 0) * 100 || data.currency !== existing.currency) {
      console.error("Paystack payment details mismatch:", reference);
      res.status(400).json({ received: true, error: "Payment details mismatch" });
      return;
    }
    if (existing.status === "success") {
      res.status(200).json({ received: true, duplicate: true, reference });
      return;
    }
    const paymentMeta = existing?.meta as { days?: number } | null;
    await activatePlan({ userId, planId, reference, amountNaira: amount, days: paymentMeta?.days, source: "paystack_webhook", email });
    const result = { ok: true, userId, email, planId };
    res.status(200).json({ received: true, ...result });
  } catch (err) {
    console.error("Paystack webhook processing failed:", err);
    res.status(500).json({ received: true, error: "Processing failed" });
  }
});
