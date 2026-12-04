// Organization email invitations.
//
// The previous implementation stored invitees as OrganizationMember rows with
// userId "pending:<email>", which violates the OrganizationMember.userId -> User foreign key, so
// every email invite failed - and there was no way to claim one. An invite is now its own record:
//   - created by an org owner/admin; holds a seat while active (seats.ts counts it)
//   - carries a secret token (only its hash is stored) that the admin shares with the invitee
//   - accepted only by a signed-in user who presents the token AND has a VERIFIED email equal to
//     the invited address (a leaked link alone is not enough)
//   - single use; expires; revocable
import { createHash, randomBytes } from "node:crypto";
import type { OrgRole } from "@prisma/client";
import { prisma } from "../prisma.js";
import { recordOrgAudit } from "./org-audit.js";

export const INVITE_TTL_MS = 14 * 86_400_000;
export type VerifiedEmailLookup = (userId: string) => Promise<string[]>;
export class InviteError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const norm = (e: string) => e.trim().toLowerCase();

/** Default lookup: the user's VERIFIED email addresses from Clerk. */
export const clerkVerifiedEmails: VerifiedEmailLookup = async (userId) => {
  const { clerkClient } = await import("@clerk/fastify");
  const user = await clerkClient.users.getUser(userId);
  return user.emailAddresses.filter((e) => e.verification?.status === "verified").map((e) => norm(e.emailAddress));
};

export function activeInviteWhere(orgId: string, now = new Date()) {
  return { orgId, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } };
}

/** Called inside the seat-admission transaction so the seat check and the insert are atomic. */
export async function createInvite(tx: Pick<typeof prisma, "organizationInvite">, input: { orgId: string; email: string; role: OrgRole; invitedBy: string }) {
  const email = norm(input.email);
  const existing = await tx.organizationInvite.findFirst({ where: { ...activeInviteWhere(input.orgId), email } });
  if (existing) throw new InviteError(409, "invite_exists", "An active invitation for this email already exists");
  const token = `tminv_${randomBytes(24).toString("base64url")}`;
  const invite = await tx.organizationInvite.create({ data: { orgId: input.orgId, email, role: input.role, invitedBy: input.invitedBy, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + INVITE_TTL_MS) } });
  return { invite, token };
}

export async function acceptInvite(input: { token: string; userId: string; lookup?: VerifiedEmailLookup; now?: Date }) {
  const now = input.now ?? new Date();
  const invite = await prisma.organizationInvite.findUnique({ where: { tokenHash: hashToken(String(input.token ?? "")) } });
  // Unknown, used, revoked and expired tokens are indistinguishable to the caller.
  if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= now) throw new InviteError(404, "invite_not_found", "Invitation not found or no longer valid");
  const emails = await (input.lookup ?? clerkVerifiedEmails)(input.userId);
  if (!emails.includes(invite.email)) throw new InviteError(403, "email_mismatch", "This invitation was sent to a different, or unverified, email address");
  const member = await prisma.$transaction(async (tx) => {
    // Single use even under concurrent acceptance: only one update can flip acceptedAt.
    const claimed = await tx.organizationInvite.updateMany({ where: { id: invite.id, acceptedAt: null, revokedAt: null }, data: { acceptedAt: now, acceptedBy: input.userId } });
    if (!claimed.count) throw new InviteError(404, "invite_not_found", "Invitation not found or no longer valid");
    await tx.user.upsert({ where: { id: input.userId }, update: {}, create: { id: input.userId } });
    const already = await tx.organizationMember.findUnique({ where: { orgId_userId: { orgId: invite.orgId, userId: input.userId } } });
    if (already) return already;
    return tx.organizationMember.create({ data: { orgId: invite.orgId, userId: input.userId, role: invite.role, invitedBy: invite.invitedBy, inviteEmail: invite.email } });
  });
  await recordOrgAudit({ orgId: invite.orgId, actor: { type: "user", id: input.userId }, action: "org.invite_accepted", targetType: "organization_invite", targetId: invite.id }).catch(() => {});
  return member;
}

export async function revokeInvite(input: { orgId: string; inviteId: string; actorId: string }) {
  const n = await prisma.organizationInvite.updateMany({ where: { id: input.inviteId, orgId: input.orgId, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
  if (n.count) await recordOrgAudit({ orgId: input.orgId, actor: { type: "user", id: input.actorId }, action: "org.invite_revoked", targetType: "organization_invite", targetId: input.inviteId }).catch(() => {});
  return n.count > 0;
}
