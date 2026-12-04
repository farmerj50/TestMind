// Seat admission for organization membership (members + active OrganizationInvite rows both hold a seat).
// The count and the insert run in ONE transaction under a per-org advisory lock, so concurrent
// invites cannot over-issue seats. Observe mode records the decision but never blocks.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordOrgAudit, type AuditActor } from "../org-audit.js";
import { resolveEntitlements } from "./entitlements.js";
import { EntitlementError, licensingMode, type LicensingMode } from "./mode.js";
import { activeInviteWhere } from "../org-invites.js";

export async function admitSeat<T>(orgId: string, actor: AuditActor, create: (tx: Prisma.TransactionClient) => Promise<T>, opts: { mode?: LicensingMode } = {}): Promise<T> {
  const mode = opts.mode ?? licensingMode();
  if (mode === "off") return prisma.$transaction(create);
  const ent = await resolveEntitlements(orgId);
  const seats = ent.limits.seats;
  let over = false;
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`seats:${orgId}`}))`;
    // Active invitations hold a seat until they are accepted, revoked or expire.
    const used = (await tx.organizationMember.count({ where: { orgId } })) + (await tx.organizationInvite.count({ where: activeInviteWhere(orgId) }));
    over = seats !== null && used >= seats;
    if (over && mode === "enforce") throw new EntitlementError("SEAT_LIMIT", `All ${seats} seat(s) are in use`, { seats, used });
    return create(tx);
  }).catch(async (err) => {
    if (err instanceof EntitlementError) await recordOrgAudit({ orgId, actor, action: "entitlement.seat_blocked", targetType: "organization", targetId: orgId, metadata: { ...err.details } }).catch(() => {});
    throw err;
  });
  if (over) await recordOrgAudit({ orgId, actor, action: "entitlement.seat_over_limit_observed", targetType: "organization", targetId: orgId, metadata: { seats } }).catch(() => {});
  return result;
}
