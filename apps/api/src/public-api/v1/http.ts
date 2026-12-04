// /v1 HTTP foundations: error envelope, rate limiting, atomic idempotency.
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";

export const API_VERSION = "2026-12-01";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) {
    super(message);
  }
}
export const notFound = () => new ApiError(404, "not_found", "Resource not found");

export function errorBody(code: string, message: string, requestId: string) {
  return { error: { code, message, requestId } };
}

// ── Rate limiting (fixed window per principal; Redis in production, memory in tests) ──
export type RateLimiter = { hit(key: string, limit: number, windowSec: number): Promise<{ ok: boolean; retryAfterSec: number }> };

export function memoryRateLimiter(): RateLimiter {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    async hit(key, limit, windowSec) {
      const now = Date.now();
      const b = buckets.get(key);
      if (!b || b.resetAt <= now) { buckets.set(key, { count: 1, resetAt: now + windowSec * 1000 }); return { ok: true, retryAfterSec: 0 }; }
      b.count++;
      return b.count <= limit ? { ok: true, retryAfterSec: 0 } : { ok: false, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
    },
  };
}

export function redisRateLimiter(redis: { incr(k: string): Promise<number>; expire(k: string, s: number): Promise<unknown>; ttl(k: string): Promise<number> }): RateLimiter {
  return {
    async hit(key, limit, windowSec) {
      const k = `v1rl:${key}:${Math.floor(Date.now() / (windowSec * 1000))}`;
      const n = await redis.incr(k);
      if (n === 1) await redis.expire(k, windowSec + 1);
      if (n <= limit) return { ok: true, retryAfterSec: 0 };
      return { ok: false, retryAfterSec: Math.max(1, await redis.ttl(k)) };
    },
  };
}

// ── Idempotency ───────────────────────────────────────────────────────────────
// The record, the work row(s) and the usage reservation are written in ONE transaction. A second
// request with the same key blocks on the unique index until the first commits, then replays the
// stored response; a different body with the same key is rejected. If the first transaction fails,
// nothing was written, so a retry with the same key performs the operation.
export type IdempotentResult = { status: number; body: unknown; resourceType?: string; resourceId?: string };

export function requestHash(method: string, url: string, body: unknown): string {
  return createHash("sha256").update(`${method} ${url}\n${JSON.stringify(body ?? null)}`).digest("hex");
}

export async function withIdempotency(
  principalId: string,
  key: string | undefined,
  hash: string,
  work: (tx: Prisma.TransactionClient) => Promise<IdempotentResult>,
): Promise<IdempotentResult & { replayed: boolean }> {
  if (!key || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new ApiError(400, "idempotency_key_required", "An Idempotency-Key header (8-128 chars: letters, digits, . _ : -) is required for this request");
  try {
    return await prisma.$transaction(async (tx) => {
      const inserted = await tx.idempotencyRecord.createMany({ skipDuplicates: true, data: [{ principalId, key, requestHash: hash, status: "in_progress", expiresAt: new Date(Date.now() + 24 * 3_600_000) }] });
      if (inserted.count === 0) {
        const existing = await tx.idempotencyRecord.findUnique({ where: { principalId_key: { principalId, key } } });
        if (!existing) throw new ApiError(409, "idempotency_in_progress", "A request with this Idempotency-Key is in progress; retry shortly");
        if (existing.requestHash !== hash) throw new ApiError(422, "idempotency_key_reused", "This Idempotency-Key was already used with a different request");
        if (existing.status !== "completed") throw new ApiError(409, "idempotency_in_progress", "A request with this Idempotency-Key is in progress; retry shortly");
        return { status: existing.statusCode ?? 200, body: existing.responseJson, resourceType: existing.resourceType ?? undefined, resourceId: existing.resourceId ?? undefined, replayed: true };
      }
      const result = await work(tx);
      await tx.idempotencyRecord.update({
        where: { principalId_key: { principalId, key } },
        data: { status: "completed", statusCode: result.status, responseJson: result.body as Prisma.InputJsonValue, resourceType: result.resourceType ?? null, resourceId: result.resourceId ?? null },
      });
      return { ...result, replayed: false };
    }, { timeout: 20_000 });
  } catch (err) {
    // Two first-time requests racing on the same key: the loser's insert waits for the winner and
    // then conflicts inside an aborted transaction - surface it as "in progress" (safe to retry).
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ApiError(409, "idempotency_in_progress", "A request with this Idempotency-Key is in progress; retry shortly");
    throw err;
  }
}
