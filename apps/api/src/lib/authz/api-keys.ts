// API keys are rotatable credentials OF a ServicePrincipal. Format: tm_<prefix>_<secret>.
// Only sha256(pepper:secret) is stored; the secret is shown once at creation and never logged.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { prisma } from "../../prisma.js";
import type { ServicePrincipalCtx } from "./principal.js";

const TOKEN_RE = /^tm_([a-z0-9]{16})_([A-Za-z0-9_-]{40,64})$/;

function pepper(): string {
  const p = process.env.TM_API_KEY_PEPPER?.trim();
  if (!p || p.length < 16) throw new Error("TM_API_KEY_PEPPER (>=16 chars) must be configured to use API keys");
  return p;
}

export function hashSecret(secret: string, pep = pepper()): string {
  return createHash("sha256").update(`${pep}:${secret}`).digest("hex");
}

export async function createApiKey(input: { principalId: string; createdBy: string; expiresAt?: Date | null }) {
  const prefix = randomBytes(10).toString("hex").slice(0, 16);
  const secret = randomBytes(36).toString("base64url");
  const row = await prisma.apiKey.create({ data: { principalId: input.principalId, prefix, secretHash: hashSecret(secret), createdBy: input.createdBy, expiresAt: input.expiresAt ?? null } });
  return { id: row.id, prefix, token: `tm_${prefix}_${secret}`, expiresAt: row.expiresAt };
}

/** Resolves a bearer token to its service principal, or null (unknown, revoked, expired, disabled, or wrong secret). */
export async function authenticateApiKey(token: string | undefined | null, now = new Date()): Promise<ServicePrincipalCtx | null> {
  const m = TOKEN_RE.exec(String(token ?? "").trim());
  if (!m) return null;
  const key = await prisma.apiKey.findUnique({ where: { prefix: m[1] }, include: { principal: { select: { id: true, orgId: true, scopes: true, disabledAt: true, name: true } } } });
  // Always compute the hash so a bad prefix and a bad secret cost the same.
  const candidate = Buffer.from(hashSecret(m[2]), "hex");
  const stored = Buffer.from(key?.secretHash ?? "0".repeat(64), "hex");
  const match = stored.length === candidate.length && timingSafeEqual(stored, candidate);
  if (!key || !match) return null;
  if (key.revokedAt || (key.expiresAt && key.expiresAt <= now) || key.principal.disabledAt) return null;
  if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > 60_000) {
    await prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: now } }).catch(() => {});
  }
  return { kind: "service", principalId: key.principal.id, orgId: key.principal.orgId, scopes: key.principal.scopes, apiKeyId: key.id, name: key.principal.name };
}
