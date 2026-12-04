import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../prisma.js";
import { recordOrgAudit } from "./org-audit.js";

export type ExecutionActor = { type: "user" | "service" | "system"; id: string | null };
export type ExecutionOrigin = "manual" | "autonomous" | "workflow" | "schedule" | "api" | "repair";
export type AttributionMetering =
  | { kind: "root"; actor: ExecutionActor; origin: ExecutionOrigin }
  | { kind: "child"; rootType: string; rootId: string }
  | { kind: "resume" };

export type ExecutionTrace = {
  origin: ExecutionOrigin;
  suiteId?: string;
  parentRunId?: string;
  retryOf?: string;
  rootSourceType: string;
  rootSourceId: string;
};

type Db = Prisma.TransactionClient;

const ORIGINS = new Set<ExecutionOrigin>(["manual", "autonomous", "workflow", "schedule", "api", "repair"]);
const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined;

function storedTrace(value: unknown): ExecutionTrace | null {
  const trace = asRecord(asRecord(value).executionTrace);
  const origin = trace.origin;
  const rootSourceType = text(trace.rootSourceType);
  const rootSourceId = text(trace.rootSourceId);
  if (!ORIGINS.has(origin as ExecutionOrigin) || !rootSourceType || !rootSourceId) return null;
  return {
    origin: origin as ExecutionOrigin,
    rootSourceType,
    rootSourceId,
    ...(text(trace.suiteId) ? { suiteId: text(trace.suiteId) } : {}),
    ...(text(trace.parentRunId) ? { parentRunId: text(trace.parentRunId) } : {}),
    ...(text(trace.retryOf) ? { retryOf: text(trace.retryOf) } : {}),
  };
}

function fallbackOrigin(actor: ExecutionActor, trigger?: string | null): ExecutionOrigin {
  if (trigger === "self-heal") return "repair";
  if (trigger === "workflow") return "workflow";
  if (trigger === "ci" || trigger === "webhook") return "api";
  if (actor.type === "service") return "api";
  if (actor.type === "system" && actor.id?.startsWith("schedule:")) return "schedule";
  if (actor.type === "system" && (actor.id === "self-heal" || actor.id?.startsWith("repair:"))) return "repair";
  return "manual";
}

async function rootAttribution(db: Db, rootType: string, rootId: string): Promise<{ actor: ExecutionActor; trace: ExecutionTrace | null } | null> {
  if (rootType === "operator_job") {
    const row = await db.operatorJob.findUnique({ where: { id: rootId }, select: { actorType: true, actorId: true, contextJson: true } });
    if (!row) return null;
    const actor: ExecutionActor = row.actorType === "user" || row.actorType === "service" || row.actorType === "system"
      ? { type: row.actorType, id: row.actorId }
      : { type: "system", id: null };
    return { actor, trace: storedTrace(row.contextJson) };
  }
  if (rootType === "test_run") {
    const row = await db.testRun.findUnique({ where: { id: rootId }, select: { actorType: true, actorId: true, trigger: true, paramsJson: true } });
    if (!row) return null;
    const actor: ExecutionActor = row.actorType === "user" || row.actorType === "service" || row.actorType === "system"
      ? { type: row.actorType, id: row.actorId }
      : { type: "system", id: null };
    return { actor, trace: storedTrace(row.paramsJson) ?? { origin: fallbackOrigin(actor, row.trigger), rootSourceType: rootType, rootSourceId: rootId } };
  }
  return null;
}

/**
 * Persist compact, server-derived attribution on execution rows before work is published.
 * Existing result/queue contracts are untouched; client-supplied executionTrace values are replaced.
 */
export async function persistExecutionAttribution(
  db: Db,
  input: { sourceType: string; sourceId: string; metering: AttributionMetering },
): Promise<{ actor: ExecutionActor; trace: ExecutionTrace; projectId: string } | null> {
  if (input.sourceType === "test_run") {
    const row = await db.testRun.findUnique({
      where: { id: input.sourceId },
      select: { projectId: true, trigger: true, paramsJson: true, rerunOfId: true, actorType: true, actorId: true },
    });
    if (!row) return null;
    const params = asRecord(row.paramsJson);
    const inherited = input.metering.kind === "child"
      ? await rootAttribution(db, input.metering.rootType, input.metering.rootId)
      : null;
    const currentActor: ExecutionActor = row.actorType === "user" || row.actorType === "service" || row.actorType === "system"
      ? { type: row.actorType, id: row.actorId }
      : { type: "system", id: null };
    const actor = input.metering.kind === "root" ? input.metering.actor : inherited?.actor ?? currentActor;
    const existing = input.metering.kind === "resume" ? storedTrace(params) : null;
    const origin = row.trigger === "self-heal" || (row.rerunOfId && row.trigger !== "manual")
      ? "repair"
      : row.trigger === "workflow"
        ? "workflow"
        : input.metering.kind === "root"
          ? input.metering.origin
          : inherited?.trace?.origin ?? existing?.origin ?? fallbackOrigin(actor, row.trigger);
    const rootSourceType = input.metering.kind === "child" ? input.metering.rootType : existing?.rootSourceType ?? input.sourceType;
    const rootSourceId = input.metering.kind === "child" ? input.metering.rootId : existing?.rootSourceId ?? input.sourceId;
    const trace: ExecutionTrace = {
      origin,
      rootSourceType,
      rootSourceId,
      ...(text(params.suiteId) ? { suiteId: text(params.suiteId) } : inherited?.trace?.suiteId ? { suiteId: inherited.trace.suiteId } : {}),
      ...(row.rerunOfId ? { parentRunId: row.rerunOfId } : {}),
      ...(text(params.retryOf) ? { retryOf: text(params.retryOf) } : {}),
    };
    await db.testRun.update({
      where: { id: input.sourceId },
      data: { actorType: actor.type, actorId: actor.id, paramsJson: { ...params, executionTrace: trace } as Prisma.InputJsonValue },
    });
    return { actor, trace, projectId: row.projectId };
  }

  if (input.sourceType === "operator_job") {
    const row = await db.operatorJob.findUnique({
      where: { id: input.sourceId },
      select: { projectId: true, contextJson: true, actorType: true, actorId: true },
    });
    if (!row) return null;
    const context = asRecord(row.contextJson);
    const inherited = input.metering.kind === "child"
      ? await rootAttribution(db, input.metering.rootType, input.metering.rootId)
      : null;
    const currentActor: ExecutionActor = row.actorType === "user" || row.actorType === "service" || row.actorType === "system"
      ? { type: row.actorType, id: row.actorId }
      : { type: "system", id: null };
    const actor = input.metering.kind === "root" ? input.metering.actor : inherited?.actor ?? currentActor;
    const existing = input.metering.kind === "resume" ? storedTrace(context) : null;
    const trace: ExecutionTrace = {
      origin: input.metering.kind === "root" ? input.metering.origin : inherited?.trace?.origin ?? existing?.origin ?? fallbackOrigin(actor),
      rootSourceType: input.metering.kind === "child" ? input.metering.rootType : existing?.rootSourceType ?? input.sourceType,
      rootSourceId: input.metering.kind === "child" ? input.metering.rootId : existing?.rootSourceId ?? input.sourceId,
      ...(text(context.suiteId) ? { suiteId: text(context.suiteId) } : inherited?.trace?.suiteId ? { suiteId: inherited.trace.suiteId } : {}),
      ...(text(context.retryOf) ? { retryOf: text(context.retryOf) } : {}),
    };
    await db.operatorJob.update({
      where: { id: input.sourceId },
      data: { actorType: actor.type, actorId: actor.id, contextJson: { ...context, executionTrace: trace } as Prisma.InputJsonValue },
    });
    return { actor, trace, projectId: row.projectId };
  }

  return null;
}

/** Denial audit deliberately accepts no request body, source text, credentials, or tokens. */
export async function recordExecutionDenial(
  input: { orgId: string | null; actor: ExecutionActor; projectId: string; origin: ExecutionOrigin; reason: "project_access_denied" | "suite_project_mismatch" },
  db: Pick<PrismaClient, "orgAuditEvent"> = prisma,
) {
  if (!input.orgId) return;
  await recordOrgAudit({
    orgId: input.orgId,
    actor: input.actor,
    action: "execution.denied",
    targetType: "project",
    targetId: input.projectId,
    metadata: { origin: input.origin, reason: input.reason },
  }, db);
}
