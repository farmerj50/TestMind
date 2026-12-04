// The single admission gate for ALL work that consumes executions or AI capacity.
//
// Every queue publication (runner/queue.ts) and every in-process executor (POST /runner/run,
// the streaming suite run) calls in here. Responsibilities:
//   - resolve the work's project/org FROM THE SOURCE ROW (never trust the caller's projectId)
//   - explicit attribution: root | child | resume (no heuristics); validate child claims
//   - atomic, idempotent metering: ledger row per (org, metric, sourceType:sourceId) inserted with
//     ON CONFLICT DO NOTHING, counter incremented by a conditional UPDATE that serializes on the
//     counter row - concurrent admissions cannot over-issue, duplicates/retries count once
//   - transactional outbox: the queue publication is stored on the reservation (publishState
//     pending) in the same transaction, published afterwards, and recovered by reconcile.ts
//   - enforcement: block only the START of new root work; children/resumes are never blocked
// User-owned projects (Project.orgId null) are not org-licensed: they are published unchanged.
import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { qeContextOf } from "../../runner/qe-orchestrator.js";
import { recordOrgAudit } from "../org-audit.js";
import { persistExecutionAttribution, type ExecutionOrigin } from "../execution-attribution.js";
import { hasFeature, resolveEntitlements, type Entitlements } from "./entitlements.js";
import { EntitlementError, licensingMode, type LicensingMode } from "./mode.js";
import type { Feature } from "./editions.js";

export type SourceType = "test_run" | "operator_job" | "self_heal" | "security_scan" | "api_test" | "evaluation" | "agent_session" | "inline_run";
export type Metric = "executions" | "ai_jobs";
export type Actor = { type: "user" | "service" | "system"; id: string | null };
export type Metering =
  | { kind: "root"; actor: Actor; origin: ExecutionOrigin }
  | { kind: "child"; rootType: SourceType; rootId: string }
  /** Re-publication of the SAME already-admitted source (e.g. crash recovery). Never re-counted. */
  | { kind: "resume" };
export type PublishSpec = { queue: string; name: string; data: unknown; opts: Record<string, unknown> };
export type Publisher = { publish(spec: PublishSpec): Promise<void>; exists(spec: PublishSpec): Promise<boolean> };

export type AdmitInput = {
  sourceType: SourceType;
  sourceId: string;
  metering: Metering;
  /** Queue publication (omit for in-process execution). */
  publish?: PublishSpec;
  /** Only for inline_run (no source row): the project the inline execution targets. */
  projectId?: string;
};
export type AdmitResult = {
  metered: boolean;
  orgId: string | null;
  decision: "allowed" | "over_limit_observed" | "child" | "resume" | "not_applicable";
  mode: LicensingMode;
};

type Tx = Prisma.TransactionClient;
type Db = PrismaClient;
const AI_FEATURE: Partial<Record<SourceType, Feature>> = { self_heal: "self_heal" };

/**
 * Raw-SQL timestamp parameter as UTC wall time. Prisma DateTime columns are `timestamp` WITHOUT
 * time zone holding UTC; a bare JS Date parameter would be converted through the session time
 * zone and silently shift the stored value (breaking counter lookups).
 */
export function utcTs(d: Date) {
  return Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}

export function periodStart(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

// ── Source registry: how to find, classify and fail each kind of work ────────────
type SourceInfo = { projectId: string | null; started: boolean; terminal: boolean; cancelledBeforeStart: boolean; metrics: Metric[]; feature?: Feature };
type SourceDef = { load(db: Tx | Db, id: string): Promise<SourceInfo | null>; markBlocked(db: Tx | Db, id: string, message: string): Promise<unknown> };

const SOURCES: Record<Exclude<SourceType, "inline_run">, SourceDef> = {
  test_run: {
    async load(db, id) {
      const r = await db.testRun.findUnique({ where: { id }, select: { projectId: true, status: true, startedAt: true, error: true } });
      if (!r) return null;
      const terminal = r.status === "succeeded" || r.status === "failed";
      return { projectId: r.projectId, started: !!r.startedAt || r.status === "running", terminal, cancelledBeforeStart: r.status === "failed" && !r.startedAt, metrics: ["executions"] };
    },
    markBlocked: (db, id, message) => db.testRun.updateMany({ where: { id, status: "queued" }, data: { status: "failed", finishedAt: new Date(), error: message } }),
  },
  operator_job: {
    async load(db, id) {
      const j = await db.operatorJob.findUnique({ where: { id }, select: { projectId: true, type: true, status: true, startedAt: true, contextJson: true } });
      if (!j) return null;
      const terminal = ["succeeded", "failed", "canceled", "partial", "unverified"].includes(j.status);
      const qe = !!qeContextOf(j.contextJson);
      const ai = qe || j.type === "autonomousDev";
      const metrics: Metric[] = j.type === "autonomousDev" ? ["ai_jobs"] : ai ? ["executions", "ai_jobs"] : ["executions"];
      return { projectId: j.projectId, started: !!j.startedAt || j.status !== "queued", terminal, cancelledBeforeStart: j.status === "canceled" && !j.startedAt, metrics, ...(qe ? { feature: "autonomous_qe" as Feature } : {}) };
    },
    markBlocked: (db, id, message) => db.operatorJob.updateMany({ where: { id, status: "queued" }, data: { status: "failed", finishedAt: new Date(), error: message } }),
  },
  self_heal: {
    async load(db, id) {
      const a = await db.testHealingAttempt.findUnique({ where: { id }, select: { status: true, run: { select: { projectId: true } } } });
      if (!a) return null;
      return { projectId: a.run.projectId, started: a.status !== "queued", terminal: ["succeeded", "failed", "skipped", "needs_review"].includes(a.status), cancelledBeforeStart: a.status === "skipped", metrics: ["ai_jobs"], feature: "self_heal" };
    },
    markBlocked: (db, id, message) => db.testHealingAttempt.updateMany({ where: { id, status: "queued" }, data: { status: "skipped", error: message, summary: message } }),
  },
  security_scan: {
    async load(db, id) {
      const s = await db.securityScanJob.findUnique({ where: { id }, select: { projectId: true, status: true } });
      if (!s) return null;
      return { projectId: s.projectId, started: s.status !== "queued", terminal: s.status === "completed" || s.status === "failed", cancelledBeforeStart: false, metrics: ["executions"] };
    },
    markBlocked: (db, id, message) => db.securityScanJob.updateMany({ where: { id, status: "queued" }, data: { status: "failed", error: message } as any }),
  },
  api_test: {
    async load(db, id) {
      const r = await db.apiTestRun.findUnique({ where: { id }, select: { projectId: true, status: true, startedAt: true } });
      if (!r) return null;
      return { projectId: r.projectId, started: r.status !== "queued" || !!r.startedAt, terminal: r.status === "completed" || r.status === "failed", cancelledBeforeStart: false, metrics: ["executions"] };
    },
    markBlocked: (db, id, message) => db.apiTestRun.updateMany({ where: { id, status: "queued" }, data: { status: "failed", error: message } as any }),
  },
  evaluation: {
    async load(db, id) {
      const r = await db.evaluationRun.findUnique({ where: { id }, select: { projectId: true, status: true } });
      if (!r) return null;
      return { projectId: r.projectId, started: r.status !== "queued", terminal: r.status === "succeeded" || r.status === "failed", cancelledBeforeStart: false, metrics: ["ai_jobs"] };
    },
    markBlocked: (db, id, message) => db.evaluationRun.updateMany({ where: { id, status: "queued" }, data: { status: "failed", error: message } as any }),
  },
  agent_session: {
    async load(db, id) {
      const s = await db.agentSession.findUnique({ where: { id }, select: { projectId: true, status: true } });
      if (!s) return null;
      return { projectId: s.projectId, started: s.status !== "draft", terminal: s.status === "ready" || s.status === "failed", cancelledBeforeStart: false, metrics: ["ai_jobs"] };
    },
    markBlocked: (db, id) => db.agentSession.updateMany({ where: { id }, data: { status: "failed" } }),
  },
};

export async function loadSource(db: Tx | Db, sourceType: SourceType, sourceId: string, projectId?: string): Promise<SourceInfo | null> {
  if (sourceType === "inline_run") return projectId ? { projectId, started: true, terminal: false, cancelledBeforeStart: false, metrics: ["executions"] } : null;
  return SOURCES[sourceType].load(db, sourceId);
}

const limitFor = (e: Entitlements, m: Metric) => (m === "executions" ? e.limits.monthlyExecutions : e.limits.monthlyAiJobs);

type Planned = { orgId: string | null; projectId: string | null; reservations: Prisma.UsageReservationCreateManyInput[]; decision: AdmitResult["decision"]; blocked: EntitlementError | null; anomaly: string | null; mode: LicensingMode; ent: Entitlements | null };

/**
 * Admission inside a transaction. Use directly (with the caller's tx) when the work row is created
 * in the same transaction (the /v1 service layer); otherwise use admitAndPublish.
 * Throws EntitlementError for blocked root work - inside a caller tx this rolls back the work row.
 */
export async function admitInTx(tx: Tx, input: AdmitInput, deps: { modeOverride?: LicensingMode; resolve?: typeof resolveEntitlements } = {}): Promise<AdmitResult & { blocked: EntitlementError | null; planned: Planned }> {
  if (!input.metering || !("kind" in input.metering)) throw new Error(`admitWork: explicit metering attribution is required for ${input.sourceType}:${input.sourceId}`);
  const source = await loadSource(tx, input.sourceType, input.sourceId, input.projectId);
  if (!source) throw new Error(`admitWork: ${input.sourceType} ${input.sourceId} not found`);
  const attribution = await persistExecutionAttribution(tx, input);
  const project = source.projectId ? await tx.project.findUnique({ where: { id: source.projectId }, select: { orgId: true } }) : null;
  const orgId = project?.orgId ?? null;
  const baseMode = deps.modeOverride ?? licensingMode();
  const actor: Actor = attribution?.actor ?? (input.metering.kind === "root" ? input.metering.actor : { type: "system", id: null });
  // Machine-originated root work is always admitted in enforce mode. Human rollout mode `off`
  // must not bypass the public API's licensing and quota contract.
  const mode: LicensingMode = actor.type === "service" ? "enforce" : baseMode;
  const planned: Planned = { orgId, projectId: source.projectId, reservations: [], decision: "not_applicable", blocked: null, anomaly: null, mode, ent: null };
  if (!orgId || mode === "off") return { metered: false, orgId, decision: "not_applicable", mode, blocked: null, planned };

  const key = `${input.sourceType}:${input.sourceId}`;
  let metering = input.metering;
  let rootRef: { type: SourceType; id: string } | null = null;

  if (metering.kind === "child") {
    const root = await tx.usageReservation.findFirst({ where: { orgId, projectId: source.projectId!, sourceType: metering.rootType, sourceId: metering.rootId, decision: { not: "blocked" } }, select: { id: true } });
    if (root) rootRef = { type: metering.rootType, id: metering.rootId };
    else {
      planned.anomaly = `child claims root ${metering.rootType}:${metering.rootId} which is not an admitted root in this project - counted as root`;
      metering = { kind: "root", actor: { type: "system", id: null }, origin: attribution?.trace.origin ?? "manual" };
    }
  } else if (metering.kind === "resume") {
    const prior = await tx.usageReservation.findFirst({ where: { orgId, sourceType: input.sourceType, sourceId: input.sourceId }, select: { id: true } });
    if (!prior) { planned.anomaly = `resume of ${key} with no prior admission - counted as root`; metering = { kind: "root", actor: { type: "system", id: null }, origin: attribution?.trace.origin ?? "manual" }; }
  }

  // Only genuine new root work started by a caller can be blocked; never children/resumes/anomalies.
  const blockable = input.metering.kind === "root";
  const ent = await (deps.resolve ?? resolveEntitlements)(orgId);
  planned.ent = ent;
  const period = periodStart();
  const publishPayload = input.publish ? (input.publish as unknown as Prisma.InputJsonValue) : undefined;
  const isInline = input.sourceType === "inline_run";

  // License state / feature gates (root only).
  if (metering.kind === "root" && blockable && mode === "enforce") {
    if (!ent.canStartWork) planned.blocked = new EntitlementError("LICENSE_INACTIVE", `License ${ent.state}: new work cannot start`, { state: ent.state, warnings: ent.warnings });
    const feature = source.feature ?? AI_FEATURE[input.sourceType];
    if (!planned.blocked && feature && !hasFeature(ent, feature)) planned.blocked = new EntitlementError("FEATURE_NOT_ENTITLED", `Feature '${feature}' is not included in this organization's entitlements`, { feature });
  }

  let decision: AdmitResult["decision"] = metering.kind === "child" ? "child" : metering.kind === "resume" ? "resume" : "allowed";
  for (const metric of source.metrics) {
    const counts = metering.kind === "root";
    const units = counts ? 1 : 0;
    const inserted = await tx.usageReservation.createMany({
      skipDuplicates: true,
      data: [{
        orgId, projectId: source.projectId!, metric, periodStart: period, units, sourceType: input.sourceType, sourceId: input.sourceId,
        rootSourceType: rootRef?.type ?? null, rootSourceId: rootRef?.id ?? null, idempotencyKey: key,
        status: isInline || !counts ? "committed" : "reserved", decision: counts ? "allowed" : decision,
        actorType: actor.type, actorId: actor.id, publishState: input.publish ? "pending" : "not_applicable", publishPayload,
      }],
    });
    if (inserted.count === 0) { if (decision === "allowed") decision = "resume"; continue; } // duplicate / retry: already counted
    if (!counts) continue;
    if (planned.blocked) {
      await tx.usageReservation.updateMany({ where: { orgId, metric, idempotencyKey: key }, data: { status: "released", decision: "blocked", units: 0, publishState: "abandoned", lastError: planned.blocked.message } });
      continue;
    }
    const col = isInline ? Prisma.sql`"committed"` : Prisma.sql`"reserved"`;
    await tx.$executeRaw`INSERT INTO "UsageCounter" ("id","orgId","metric","periodStart","reserved","committed","updatedAt") VALUES (${`uc_${orgId}_${metric}_${period.getTime()}`}, ${orgId}, ${metric}, ${utcTs(period)}, 0, 0, (NOW() AT TIME ZONE 'UTC')) ON CONFLICT DO NOTHING`;
    const limit = limitFor(ent, metric);
    let ok = 1;
    if (limit !== null) {
      ok = await tx.$executeRaw`UPDATE "UsageCounter" SET ${col} = ${col} + ${units}, "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${orgId} AND "metric" = ${metric} AND "periodStart" = ${utcTs(period)} AND "reserved" + "committed" + ${units} <= ${limit}`;
    }
    if (!ok) {
      if (mode === "enforce" && blockable) {
        planned.blocked = new EntitlementError("ENTITLEMENT_LIMIT", `Monthly ${metric} limit (${limit}) reached`, { metric, limit });
        await tx.usageReservation.updateMany({ where: { orgId, metric, idempotencyKey: key }, data: { status: "released", decision: "blocked", units: 0, publishState: "abandoned", lastError: planned.blocked.message } });
        continue;
      }
      await tx.usageReservation.updateMany({ where: { orgId, metric, idempotencyKey: key }, data: { decision: "over_limit_observed" } });
      decision = "over_limit_observed";
    }
    if (limit === null || !ok) await tx.$executeRaw`UPDATE "UsageCounter" SET ${col} = ${col} + ${units}, "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${orgId} AND "metric" = ${metric} AND "periodStart" = ${utcTs(period)}`;
  }
  // A block on one metric releases what was reserved for the others in this admission.
  if (planned.blocked) {
    const held = await tx.usageReservation.findMany({ where: { orgId, idempotencyKey: key, status: { in: ["reserved", "committed"] }, units: { gt: 0 } } });
    for (const r of held) {
      const n = await tx.usageReservation.updateMany({ where: { id: r.id, status: r.status }, data: { status: "released", decision: "blocked", publishState: "abandoned" } });
      if (n.count) await tx.$executeRaw`UPDATE "UsageCounter" SET ${r.status === "committed" ? Prisma.sql`"committed"` : Prisma.sql`"reserved"`} = GREATEST(0, ${r.status === "committed" ? Prisma.sql`"committed"` : Prisma.sql`"reserved"`} - ${r.units}), "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${orgId} AND "metric" = ${r.metric} AND "periodStart" = ${utcTs(r.periodStart)}`;
    }
  }
  planned.decision = decision;
  return { metered: true, orgId, decision, mode, blocked: planned.blocked, planned };
}

async function auditAdmission(input: AdmitInput, r: { orgId: string | null; decision: string; blocked: EntitlementError | null; planned: Planned }) {
  if (!r.orgId) return;
  const actor: Actor = input.metering.kind === "root" ? input.metering.actor : { type: "system", id: null };
  if (r.planned.anomaly) await recordOrgAudit({ orgId: r.orgId, actor, action: "metering.attribution_anomaly", targetType: input.sourceType, targetId: input.sourceId, metadata: { reason: r.planned.anomaly } }).catch(() => {});
  if (r.blocked) await recordOrgAudit({ orgId: r.orgId, actor, action: "entitlement.blocked", targetType: input.sourceType, targetId: input.sourceId, metadata: { code: r.blocked.code, message: r.blocked.message, mode: r.planned.mode } }).catch(() => {});
  else if (r.decision === "over_limit_observed") await recordOrgAudit({ orgId: r.orgId, actor, action: "entitlement.over_limit_observed", targetType: input.sourceType, targetId: input.sourceId, metadata: { mode: r.planned.mode } }).catch(() => {});
}

/** Publishes the outbox entries of an admitted source; on failure releases them (compensation). */
export async function publishAdmitted(sourceType: SourceType, sourceId: string, publisher: Publisher, fallback?: PublishSpec, db: Db = prisma): Promise<void> {
  const pending = await db.usageReservation.findMany({ where: { sourceType, sourceId, publishState: { in: ["pending", "published"] } } });
  // The caller's current spec wins (e.g. a resume phase); the stored outbox payload is for crash recovery.
  const spec = fallback ?? (pending.find((p) => p.publishPayload)?.publishPayload as unknown as PublishSpec | undefined);
  if (!spec) return;
  try {
    await publisher.publish(spec);
  } catch (err: any) {
    await releaseSource(sourceType, sourceId, `publish failed: ${String(err?.message ?? err).slice(0, 300)}`, db);
    throw err;
  }
  if (pending.length) await db.usageReservation.updateMany({ where: { sourceType, sourceId, publishState: "pending" }, data: { publishState: "published", publishAttempts: { increment: 1 } } });
}

/**
 * Outbox publication for work admitted INSIDE a caller transaction (the /v1 service layer): the
 * work row and reservation are already committed, so a queue outage must not lose or release the
 * work - the entry stays publishState=pending and reconcile.ts republishes it.
 */
export async function publishOutbox(sourceType: SourceType, sourceId: string, publisher: Publisher, db: Db = prisma): Promise<"published" | "pending"> {
  const rows = await db.usageReservation.findMany({ where: { sourceType, sourceId, publishState: "pending" } });
  const spec = rows.find((r) => r.publishPayload)?.publishPayload as unknown as PublishSpec | undefined;
  if (!spec) return "published";
  try {
    await publisher.publish(spec);
    await db.usageReservation.updateMany({ where: { sourceType, sourceId, publishState: "pending" }, data: { publishState: "published", publishAttempts: { increment: 1 } } });
    return "published";
  } catch (err: any) {
    await db.usageReservation.updateMany({ where: { sourceType, sourceId, publishState: "pending" }, data: { publishAttempts: { increment: 1 }, lastError: `publish failed: ${String(err?.message ?? err).slice(0, 300)}` } });
    return "pending";
  }
}

/** Releases every still-reserved reservation of a source (idempotent: each is released at most once). */
export async function releaseSource(sourceType: SourceType, sourceId: string, reason: string, db: Db = prisma) {
  const rows = await db.usageReservation.findMany({ where: { sourceType, sourceId, status: "reserved" } });
  for (const r of rows) {
    await db.$transaction(async (tx) => {
      const n = await tx.usageReservation.updateMany({ where: { id: r.id, status: "reserved" }, data: { status: "released", publishState: r.publishState === "published" ? "published" : "abandoned", lastError: reason } });
      if (n.count && r.units) await tx.$executeRaw`UPDATE "UsageCounter" SET "reserved" = GREATEST(0, "reserved" - ${r.units}), "updatedAt" = (NOW() AT TIME ZONE 'UTC') WHERE "orgId" = ${r.orgId} AND "metric" = ${r.metric} AND "periodStart" = ${utcTs(r.periodStart)}`;
    });
  }
}

/**
 * Admission for legacy/worker paths whose work row already exists: own transaction, then outbox
 * publication. Blocked root work marks the source failed with ENTITLEMENT_* and throws.
 */
export async function admitAndPublish(input: AdmitInput, publisher: Publisher | null, deps: { modeOverride?: LicensingMode; db?: Db } = {}): Promise<AdmitResult> {
  const db = deps.db ?? prisma;
  const r = await db.$transaction((tx) => admitInTx(tx, input, { modeOverride: deps.modeOverride }));
  await auditAdmission(input, r);
  if (r.blocked) {
    if (input.sourceType !== "inline_run") await SOURCES[input.sourceType].markBlocked(db, input.sourceId, `[${r.blocked.code}] ${r.blocked.message}`).catch(() => {});
    throw r.blocked;
  }
  if (input.publish && publisher) {
    if (r.metered) await publishAdmitted(input.sourceType, input.sourceId, publisher, input.publish, db);
    else await publisher.publish(input.publish);
  }
  return { metered: r.metered, orgId: r.orgId, decision: r.decision, mode: r.mode };
}

export { auditAdmission };
