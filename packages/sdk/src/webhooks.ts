// Receiver-side verification of TestMind webhooks.
//   const r = verifyWebhook({ secret, headers: req.headers, body: rawBody, dedupe: store });
//   if (!r.ok) return res.status(400).end();
// Pass the RAW request body (the exact bytes received), not a re-serialized object.
import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookVerification = { ok: true; id: string; event: { id: string; type: string; createdAt: string; data: unknown } } | { ok: false; reason: "missing_headers" | "bad_signature" | "stale_timestamp" | "replayed" | "invalid_body" };

/** Remembers processed delivery ids for the tolerance window (replay protection). Bring your own for multi-instance receivers. */
export class InMemoryDedupe {
  readonly #seen = new Map<string, number>();
  constructor(private readonly ttlMs = 10 * 60_000) {}
  /** Returns true if the id was already seen; otherwise records it. */
  checkAndRecord(id: string, now = Date.now()): boolean {
    for (const [k, t] of this.#seen) if (now - t > this.ttlMs) this.#seen.delete(k);
    if (this.#seen.has(id)) return true;
    this.#seen.set(id, now);
    return false;
  }
}

export function verifyWebhook(input: { secret: string; headers: Record<string, string | string[] | undefined> | Headers; body: string; toleranceSec?: number; now?: number; dedupe?: { checkAndRecord(id: string): boolean } }): WebhookVerification {
  const get = (k: string) => {
    if (typeof (input.headers as Headers).get === "function") return (input.headers as Headers).get(k) ?? undefined;
    const h = input.headers as Record<string, string | string[] | undefined>;
    const v = h[k] ?? Object.entries(h).find(([n]) => n.toLowerCase() === k)?.[1];
    return Array.isArray(v) ? v[0] : v;
  };
  const id = get("testmind-webhook-id"), tsRaw = get("testmind-webhook-timestamp"), sig = get("testmind-webhook-signature");
  const ts = Number(tsRaw);
  if (!id || !sig || !tsRaw || !Number.isFinite(ts)) return { ok: false, reason: "missing_headers" };
  const expected = Buffer.from(`v1=${createHmac("sha256", input.secret).update(`${id}.${ts}.${input.body}`).digest("hex")}`);
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad_signature" };
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (input.toleranceSec ?? 300)) return { ok: false, reason: "stale_timestamp" };
  let event: any;
  try { event = JSON.parse(input.body); } catch { return { ok: false, reason: "invalid_body" }; }
  // Dedupe only after the signature is proven, so forged requests cannot poison the store.
  if (input.dedupe?.checkAndRecord(id)) return { ok: false, reason: "replayed" };
  return { ok: true, id, event };
}
