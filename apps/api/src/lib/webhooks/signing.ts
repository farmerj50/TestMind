// Webhook signatures: HMAC-SHA256 over `${id}.${timestamp}.${rawBody}`.
// Headers: TestMind-Webhook-Id, TestMind-Webhook-Timestamp (unix seconds), TestMind-Webhook-Signature ("v1=<hex>").
// Receivers must (1) verify the signature in constant time, (2) reject timestamps outside the
// tolerance window, (3) reject an id they have already processed (replay / at-least-once retries).
import { createHmac, timingSafeEqual } from "node:crypto";

export const WEBHOOK_TOLERANCE_SEC = 300;

export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${id}.${timestamp}.${body}`).digest("hex")}`;
}

export function webhookHeaders(secret: string, id: string, timestamp: number, body: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "user-agent": "TestMind-Webhooks/1",
    "testmind-webhook-id": id,
    "testmind-webhook-timestamp": String(timestamp),
    "testmind-webhook-signature": signWebhook(secret, id, timestamp, body),
  };
}

export type VerifyResult = { ok: true; id: string } | { ok: false; reason: "missing_headers" | "bad_signature" | "stale_timestamp" | "replayed" };

export function verifyWebhook(input: { secret: string; headers: Record<string, string | string[] | undefined>; body: string; now?: number; toleranceSec?: number; seen?: (id: string) => boolean }): VerifyResult {
  const h = (k: string) => { const v = input.headers[k] ?? input.headers[k.toLowerCase()]; return Array.isArray(v) ? v[0] : v; };
  const id = h("testmind-webhook-id"), ts = Number(h("testmind-webhook-timestamp")), sig = h("testmind-webhook-signature");
  if (!id || !sig || !Number.isFinite(ts)) return { ok: false, reason: "missing_headers" };
  const expected = Buffer.from(signWebhook(input.secret, id, ts, input.body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad_signature" };
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (input.toleranceSec ?? WEBHOOK_TOLERANCE_SEC)) return { ok: false, reason: "stale_timestamp" };
  if (input.seen?.(id)) return { ok: false, reason: "replayed" };
  return { ok: true, id };
}
