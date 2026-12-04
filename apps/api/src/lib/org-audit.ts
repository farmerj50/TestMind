// Organization-scoped, append-only audit trail for licensing, entitlement, principal, key and
// machine-API events. Metadata is redacted before it is stored.
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { redactForCopilot } from "./copilot/redact.js";

export type AuditActor = { type: "user" | "service" | "system"; id: string | null };

type Db = { orgAuditEvent: { create(args: { data: Prisma.OrgAuditEventUncheckedCreateInput }): Promise<unknown> } };

export async function recordOrgAudit(
  input: { orgId: string; actor: AuditActor; action: string; targetType: string; targetId?: string | null; metadata?: Record<string, unknown> },
  db: Db = prisma,
) {
  await db.orgAuditEvent.create({
    data: {
      orgId: input.orgId,
      actorType: input.actor.type,
      actorId: input.actor.id,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      metadataJson: input.metadata ? (redactForCopilot(input.metadata) as Prisma.InputJsonValue) : undefined,
    },
  });
}
