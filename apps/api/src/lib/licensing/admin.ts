// License + service-principal administration. Every change writes an OrgAuditEvent.
// License ISSUANCE is a TestMind operator action (scripts/license-admin.ts with the signing key),
// never a customer action. Customers manage their own service principals, grants and keys.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordOrgAudit, type AuditActor } from "../org-audit.js";
import { createApiKey } from "../authz/api-keys.js";
import { PROJECT_PERMISSIONS, SCOPES } from "../authz/principal.js";
import { EDITIONS, type Edition } from "./editions.js";
import { signLicense, tokenHash, verifyLicense, type LicensePayload } from "./token.js";

const DAY = 86_400_000;
export class AdminError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export async function issueLicense(input: { orgId: string; edition: Edition; seats?: number | null; startsAt?: Date; expiresAt: Date; graceDays?: number; entitlements?: unknown; installationId?: string; signingKeyPem: string; kid: string; actor: AuditActor }) {
  if (!EDITIONS.includes(input.edition)) throw new AdminError(400, `Unknown edition ${input.edition}`);
  const org = await prisma.organization.findUnique({ where: { id: input.orgId }, select: { id: true } });
  if (!org) throw new AdminError(404, "Organization not found");
  const startsAt = input.startsAt ?? new Date();
  if (input.expiresAt <= startsAt) throw new AdminError(400, "expiresAt must be after startsAt");
  const draft = await prisma.license.create({ data: { orgId: input.orgId, edition: input.edition, seats: input.seats ?? null, startsAt, expiresAt: input.expiresAt, graceDays: input.graceDays ?? 7, entitlementsJson: (input.entitlements ?? {}) as Prisma.InputJsonValue, tokenHash: `pending-${Date.now()}-${Math.random()}`, keyId: input.kid, issuedBy: input.actor.id ?? "system" } });
  const payload: LicensePayload = { v: 1, licenseId: draft.id, orgId: input.orgId, edition: input.edition, seats: input.seats ?? null, entitlements: input.entitlements ?? {}, nbf: Math.floor(startsAt.getTime() / 1000), exp: Math.floor(input.expiresAt.getTime() / 1000), graceDays: input.graceDays ?? 7, kid: input.kid, ...(input.installationId ? { installationId: input.installationId } : {}) };
  const token = signLicense(payload, input.signingKeyPem);
  const license = await prisma.license.update({ where: { id: draft.id }, data: { tokenHash: tokenHash(token) } });
  await recordOrgAudit({ orgId: input.orgId, actor: input.actor, action: "license.issued", targetType: "license", targetId: license.id, metadata: { edition: license.edition, seats: license.seats, expiresAt: license.expiresAt.toISOString(), kid: input.kid } });
  return { license, token };
}

export async function renewLicense(input: { licenseId: string; expiresAt: Date; signingKeyPem: string; kid: string; actor: AuditActor }) {
  const l = await prisma.license.findUnique({ where: { id: input.licenseId } });
  if (!l) throw new AdminError(404, "License not found");
  if (l.status === "revoked") throw new AdminError(409, "A revoked license cannot be renewed; issue a new one");
  const payload: LicensePayload = { v: 1, licenseId: l.id, orgId: l.orgId, edition: l.edition as Edition, seats: l.seats, entitlements: l.entitlementsJson, nbf: Math.floor(l.startsAt.getTime() / 1000), exp: Math.floor(input.expiresAt.getTime() / 1000), graceDays: l.graceDays, kid: input.kid };
  const token = signLicense(payload, input.signingKeyPem);
  const license = await prisma.license.update({ where: { id: l.id }, data: { expiresAt: input.expiresAt, tokenHash: tokenHash(token), keyId: input.kid } });
  await recordOrgAudit({ orgId: l.orgId, actor: input.actor, action: "license.renewed", targetType: "license", targetId: l.id, metadata: { from: l.expiresAt.toISOString(), to: input.expiresAt.toISOString() } });
  return { license, token };
}

export async function setLicenseStatus(input: { licenseId: string; status: "active" | "suspended" | "revoked"; reason?: string; actor: AuditActor }) {
  const l = await prisma.license.findUnique({ where: { id: input.licenseId } });
  if (!l) throw new AdminError(404, "License not found");
  if (l.status === "revoked") throw new AdminError(409, "License is already revoked");
  const license = await prisma.license.update({ where: { id: l.id }, data: { status: input.status, ...(input.status === "revoked" ? { revokedAt: new Date(), revokeReason: input.reason ?? null } : {}) } });
  await recordOrgAudit({ orgId: l.orgId, actor: input.actor, action: `license.${input.status === "active" ? "reactivated" : input.status}`, targetType: "license", targetId: l.id, metadata: { from: l.status, reason: input.reason ?? null } });
  return license;
}

/** Self-hosted: import a signed token issued by TestMind into this installation (offline verification). */
export async function activateLicenseToken(input: { token: string; publicKeys: Record<string, string>; installationId: string; actor: AuditActor }) {
  const v = verifyLicense(input.token, input.publicKeys, { installationId: input.installationId });
  if (!v.ok) throw new AdminError(400, `License token rejected: ${(v as { reason: string }).reason}`);
  const p = v.payload;
  const org = await prisma.organization.findUnique({ where: { id: p.orgId }, select: { id: true } });
  if (!org) throw new AdminError(404, "The license's organization does not exist in this installation");
  const hash = tokenHash(input.token);
  const license = await prisma.license.upsert({
    where: { tokenHash: hash },
    update: {},
    create: { id: p.licenseId, orgId: p.orgId, edition: p.edition, seats: p.seats, startsAt: new Date(p.nbf * 1000), expiresAt: new Date(p.exp * 1000), graceDays: p.graceDays, entitlementsJson: (p.entitlements ?? {}) as Prisma.InputJsonValue, tokenHash: hash, keyId: p.kid, issuedBy: "imported" },
  });
  await prisma.licenseActivation.upsert({ where: { licenseId_installationId: { licenseId: license.id, installationId: input.installationId } }, update: { mode: "self_hosted" }, create: { licenseId: license.id, installationId: input.installationId, mode: "self_hosted" } });
  await recordOrgAudit({ orgId: p.orgId, actor: input.actor, action: "license.activated", targetType: "license", targetId: license.id, metadata: { installationId: input.installationId, edition: p.edition, expiresAt: new Date(p.exp * 1000).toISOString() } });
  return license;
}

// ── Service principals ──────────────────────────────────────────────────────────

export async function createServicePrincipal(input: { orgId: string; name: string; scopes: string[]; actor: AuditActor }) {
  const bad = input.scopes.filter((s) => !(SCOPES as readonly string[]).includes(s));
  if (bad.length) throw new AdminError(400, `Unknown scope(s): ${bad.join(", ")}`);
  const sp = await prisma.servicePrincipal.create({ data: { orgId: input.orgId, name: input.name.slice(0, 120), scopes: [...new Set(input.scopes)], createdBy: input.actor.id ?? "system" } });
  await recordOrgAudit({ orgId: input.orgId, actor: input.actor, action: "service_principal.created", targetType: "service_principal", targetId: sp.id, metadata: { name: sp.name, scopes: sp.scopes } });
  return sp;
}

/** Grants a principal permissions on a project. The project MUST be attached to the principal's org. */
export async function grantProject(input: { principalId: string; projectId: string; permissions: string[]; actor: AuditActor }) {
  const sp = await prisma.servicePrincipal.findUnique({ where: { id: input.principalId } });
  if (!sp || sp.disabledAt) throw new AdminError(404, "Service principal not found");
  const bad = input.permissions.filter((p) => !(PROJECT_PERMISSIONS as readonly string[]).includes(p));
  if (bad.length || !input.permissions.length) throw new AdminError(400, `Invalid permissions: ${bad.join(", ") || "(none)"}`);
  const project = await prisma.project.findUnique({ where: { id: input.projectId }, select: { orgId: true } });
  // Never let a grant cross organizations or reach a user-owned project.
  if (!project || project.orgId !== sp.orgId) throw new AdminError(404, "Project not found in this organization");
  const grant = await prisma.servicePrincipalProject.upsert({ where: { principalId_projectId: { principalId: sp.id, projectId: input.projectId } }, update: { permissions: [...new Set(input.permissions)] }, create: { principalId: sp.id, projectId: input.projectId, permissions: [...new Set(input.permissions)] } });
  await recordOrgAudit({ orgId: sp.orgId, actor: input.actor, action: "service_principal.granted", targetType: "project", targetId: input.projectId, metadata: { principalId: sp.id, permissions: grant.permissions } });
  return grant;
}

export async function revokeGrant(input: { principalId: string; projectId: string; actor: AuditActor; orgId: string }) {
  const n = await prisma.servicePrincipalProject.deleteMany({ where: { principalId: input.principalId, projectId: input.projectId, principal: { orgId: input.orgId } } });
  if (n.count) await recordOrgAudit({ orgId: input.orgId, actor: input.actor, action: "service_principal.grant_revoked", targetType: "project", targetId: input.projectId, metadata: { principalId: input.principalId } });
  return n.count > 0;
}

export async function issueApiKey(input: { principalId: string; orgId: string; actor: AuditActor; expiresInDays?: number }) {
  const sp = await prisma.servicePrincipal.findFirst({ where: { id: input.principalId, orgId: input.orgId, disabledAt: null } });
  if (!sp) throw new AdminError(404, "Service principal not found");
  const key = await createApiKey({ principalId: sp.id, createdBy: input.actor.id ?? "system", expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * DAY) : null });
  await recordOrgAudit({ orgId: sp.orgId, actor: input.actor, action: "api_key.created", targetType: "api_key", targetId: key.id, metadata: { principalId: sp.id, prefix: key.prefix, expiresAt: key.expiresAt?.toISOString() ?? null } });
  return key; // token returned exactly once
}

export async function revokeApiKey(input: { keyId: string; orgId: string; actor: AuditActor }) {
  const n = await prisma.apiKey.updateMany({ where: { id: input.keyId, revokedAt: null, principal: { orgId: input.orgId } }, data: { revokedAt: new Date() } });
  if (n.count) await recordOrgAudit({ orgId: input.orgId, actor: input.actor, action: "api_key.revoked", targetType: "api_key", targetId: input.keyId });
  return n.count > 0;
}

export async function disableServicePrincipal(input: { principalId: string; orgId: string; actor: AuditActor }) {
  const n = await prisma.servicePrincipal.updateMany({ where: { id: input.principalId, orgId: input.orgId, disabledAt: null }, data: { disabledAt: new Date() } });
  if (n.count) await recordOrgAudit({ orgId: input.orgId, actor: input.actor, action: "service_principal.disabled", targetType: "service_principal", targetId: input.principalId });
  return n.count > 0;
}
