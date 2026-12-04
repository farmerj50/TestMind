// Usage reconciliation. The ledger (UsageReservation) is the source of truth; this repairs
// everything that can drift:
//   1. outbox: reservations still publishState=pending (process crashed between commit and
//      queue publication) are republished (same BullMQ jobId -> idempotent) or released
//   2. settlement: reserved -> committed once the source started/finished; reserved -> released
//      when it was cancelled before starting or vanished
//   3. orphans: queued org work with no admission at all is REPORTED (audited), never run
//   4. counters are recomputed from the ledger
// Every transition is a conditional update on the reservation's current state, so concurrent
// reconcilers (or a reconciler racing the API) cannot double-apply a counter change.
import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordOrgAudit } from "../org-audit.js";
import { loadSource, utcTs, type Publisher, type PublishSpec, type SourceType } from "./admission.js";

export type ReconcileReport = { republished: string[]; recoveredLost: string[]; markedPublished: string[]; abandoned: string[]; committed: number; released: number; orphans: Array<{ sourceType: string; sourceId: string; orgId: string }>; countersRecomputed: number };

export async function reconcileUsage(opts: { publisher: Publisher | null; now?: Date; pendingAfterMs?: number; staleReservedAfterMs?: number; orphanAfterMs?: number; orgId?: string; db?: PrismaClient } ): Promise<ReconcileReport> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const report: ReconcileReport = { republished: [], recoveredLost: [], markedPublished: [], abandoned: [], committed: 0, released: 0, orphans: [], countersRecomputed: 0 };
  const orgFilter = opts.orgId ? { orgId: opts.orgId } : {};

  // 1. Outbox recovery.
  const pending = await db.usageReservation.findMany({ where: { ...orgFilter, publishState: "pending", createdAt: { lt: new Date(now.getTime() - (opts.pendingAfterMs ?? 120_000)) } }, orderBy: { createdAt: "asc" }, take: 500 });
  const bySource = new Map<string, typeof pending>();
  for (const r of pending) bySource.set(`${r.sourceType}:${r.sourceId}`, [...(bySource.get(`${r.sourceType}:${r.sourceId}`) ?? []), r]);
  for (const [key, rows] of bySource) {
    const r0 = rows[0];
    const spec = rows.find((r) => r.publishPayload)?.publishPayload as unknown as PublishSpec | undefined;
    const src = await loadSource(db, r0.sourceType as SourceType, r0.sourceId);
    if (spec && opts.publisher && (await opts.publisher.exists(spec).catch(() => false))) {
      await db.usageReservation.updateMany({ where: { id: { in: rows.map((r) => r.id) }, publishState: "pending" }, data: { publishState: "published" } });
      report.markedPublished.push(key);
      continue;
    }
    if (spec && opts.publisher && src && !src.terminal && !src.started) {
      try {
        await opts.publisher.publish(spec);
        await db.usageReservation.updateMany({ where: { id: { in: rows.map((r) => r.id) }, publishState: "pending" }, data: { publishState: "published", publishAttempts: { increment: 1 } } });
        report.republished.push(key);
      } catch (err: any) {
        await db.usageReservation.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { publishAttempts: { increment: 1 }, lastError: String(err?.message ?? err).slice(0, 300) } });
      }
      continue;
    }
    // Source gone/finished (or nothing to publish): nothing will ever run - stop holding quota.
    for (const r of rows) {
      const n = await releaseOne(db, r, "outbox entry abandoned: source missing or already terminal");
      if (n) report.released++;
      await db.usageReservation.updateMany({ where: { id: r.id, publishState: "pending" }, data: { publishState: "abandoned" } });
    }
    report.abandoned.push(key);
  }

  // 1b. Lost publications: published, but the queue no longer has the job (Redis flush/eviction/
  //     failover) while the source is still queued and never started -> republish (same jobId).
  //     Started or finished work is never republished, so nothing can execute twice.
  if (opts.publisher) {
    const published = await db.usageReservation.findMany({ where: { ...orgFilter, publishState: "published", publishPayload: { not: Prisma.AnyNull }, updatedAt: { lt: new Date(now.getTime() - (opts.pendingAfterMs ?? 120_000)) } }, orderBy: { updatedAt: "asc" }, take: 500 });
    const seen = new Set<string>();
    for (const r of published) {
      const key = `${r.sourceType}:${r.sourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const src = await loadSource(db, r.sourceType as SourceType, r.sourceId);
      if (!src || src.started || src.terminal) continue;
      const spec = r.publishPayload as unknown as PublishSpec;
      if (await opts.publisher.exists(spec).catch(() => true)) continue; // unknown -> assume present (never duplicate)
      try {
        await opts.publisher.publish(spec);
        await db.usageReservation.updateMany({ where: { sourceType: r.sourceType, sourceId: r.sourceId, publishState: "published" }, data: { publishAttempts: { increment: 1 }, lastError: "republished: queue lost the job" } });
        report.recoveredLost.push(key);
      } catch (err: any) {
        await db.usageReservation.updateMany({ where: { id: r.id }, data: { lastError: String(err?.message ?? err).slice(0, 300) } });
      }
    }
  }

  // 2. Settlement of reserved quota.
  const reserved = await db.usageReservation.findMany({ where: { ...orgFilter, status: "reserved" }, take: 2000 });
  for (const r of reserved) {
    const src = await loadSource(db, r.sourceType as SourceType, r.sourceId);
    if (!src) {
      if (now.getTime() - r.createdAt.getTime() > (opts.staleReservedAfterMs ?? 3_600_000)) { if (await releaseOne(db, r, "source no longer exists")) report.released++; }
      continue;
    }
    if (src.cancelledBeforeStart) { if (await releaseOne(db, r, "cancelled before it started")) report.released++; continue; }
    if (src.started || src.terminal) { if (await commitOne(db, r)) report.committed++; }
  }

  // 3. Orphans: queued org work that was never admitted (e.g. crash before admission). Reported only.
  const cutoff = new Date(now.getTime() - (opts.orphanAfterMs ?? 600_000));
  const candidates = [
    ...(await db.testRun.findMany({ where: { status: "queued", createdAt: { lt: cutoff }, project: { orgId: opts.orgId ?? { not: null } } }, select: { id: true, project: { select: { orgId: true } } }, take: 200 })).map((r) => ({ sourceType: "test_run", sourceId: r.id, orgId: r.project.orgId! })),
    ...(await db.operatorJob.findMany({ where: { status: "queued", createdAt: { lt: cutoff }, project: { orgId: opts.orgId ?? { not: null } } }, select: { id: true, project: { select: { orgId: true } } }, take: 200 })).map((j) => ({ sourceType: "operator_job", sourceId: j.id, orgId: j.project.orgId! })),
  ];
  for (const c of candidates) {
    const admitted = await db.usageReservation.findFirst({ where: { sourceType: c.sourceType, sourceId: c.sourceId }, select: { id: true } });
    if (admitted) continue;
    report.orphans.push(c);
    const seen = await db.orgAuditEvent.findFirst({ where: { orgId: c.orgId, action: "metering.orphan_source", targetId: c.sourceId }, select: { id: true } });
    if (!seen) await recordOrgAudit({ orgId: c.orgId, actor: { type: "system", id: null }, action: "metering.orphan_source", targetType: c.sourceType, targetId: c.sourceId, metadata: { note: "queued work with no admission record; not executed by reconciliation" } }, db);
  }

  // 4. Counters are a cache of the ledger.
  report.countersRecomputed = await recomputeCounters(db, opts.orgId);
  return report;
}

type Row = { id: string; orgId: string; metric: string; periodStart: Date; units: number };

async function releaseOne(db: PrismaClient, r: Row, reason: string): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const n = await tx.usageReservation.updateMany({ where: { id: r.id, status: "reserved" }, data: { status: "released", lastError: reason } });
    if (n.count && r.units) await tx.$executeRaw`UPDATE "UsageCounter" SET "reserved" = GREATEST(0, "reserved" - ${r.units}), "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${r.orgId} AND "metric" = ${r.metric} AND "periodStart" = ${utcTs(r.periodStart)}`;
    return n.count > 0;
  });
}

async function commitOne(db: PrismaClient, r: Row): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const n = await tx.usageReservation.updateMany({ where: { id: r.id, status: "reserved" }, data: { status: "committed" } });
    if (n.count && r.units) await tx.$executeRaw`UPDATE "UsageCounter" SET "reserved" = GREATEST(0, "reserved" - ${r.units}), "committed" = "committed" + ${r.units}, "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${r.orgId} AND "metric" = ${r.metric} AND "periodStart" = ${utcTs(r.periodStart)}`;
    return n.count > 0;
  });
}

export async function recomputeCounters(db: PrismaClient = prisma, orgId?: string): Promise<number> {
  const keys = new Map<string, { orgId: string; metric: string; periodStart: Date }>();
  const keyOf = (s: { orgId: string; metric: string; periodStart: Date }) => `${s.orgId}|${s.metric}|${s.periodStart.toISOString()}`;
  for (const k of await db.usageReservation.groupBy({ by: ["orgId", "metric", "periodStart"], where: orgId ? { orgId } : {} })) keys.set(keyOf(k), k);
  for (const c of await db.usageCounter.findMany({ where: orgId ? { orgId } : {}, select: { orgId: true, metric: true, periodStart: true } })) keys.set(keyOf(c), c);
  for (const k of keys.values()) {
    // Lock the counter row first: admissions update the same row, so they serialize with this
    // recomputation and the sum below always reflects committed ledger state.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO "UsageCounter" ("id","orgId","metric","periodStart","reserved","committed","updatedAt") VALUES (${`uc_${k.orgId}_${k.metric}_${k.periodStart.getTime()}`}, ${k.orgId}, ${k.metric}, ${utcTs(k.periodStart)}, 0, 0, (NOW() AT TIME ZONE 'UTC')) ON CONFLICT DO NOTHING`;
      await tx.$queryRaw`SELECT "id" FROM "UsageCounter" WHERE "orgId" = ${k.orgId} AND "metric" = ${k.metric} AND "periodStart" = ${utcTs(k.periodStart)} FOR UPDATE`;
      const sums = await tx.usageReservation.groupBy({ by: ["status"], where: { orgId: k.orgId, metric: k.metric, periodStart: k.periodStart, status: { in: ["reserved", "committed"] } }, _sum: { units: true } });
      const reserved = sums.find((x) => x.status === "reserved")?._sum.units ?? 0;
      const committed = sums.find((x) => x.status === "committed")?._sum.units ?? 0;
      await tx.$executeRaw`UPDATE "UsageCounter" SET "reserved" = ${reserved}, "committed" = ${committed}, "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${k.orgId} AND "metric" = ${k.metric} AND "periodStart" = ${utcTs(k.periodStart)}`;
    });
  }
  return keys.size;
}

export const _internal = { releaseOne, commitOne, Prisma };
