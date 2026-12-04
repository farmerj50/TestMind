// Entitlement resolution for an organization.
//
// Hosted (default): the org's newest License row is authoritative (status, validity window, grace).
// Self-hosted (TM_DEPLOYMENT_MODE=self_hosted): the installation's signed token (TM_LICENSE_TOKEN)
// must verify offline against TM_LICENSE_PUBLIC_KEYS; optional online revalidation catches
// revocation. During a validation OUTAGE the last good result (LicenseActivation) is honoured for
// graceDays; past that, only the start of new work is refused - reads and in-flight work continue.
// Unlicensed orgs fall back to their PlanTier (today's behaviour) without machine API access.
import type { PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { EDITION_CATALOG, applyOverrides, planFallback, type Edition, type Feature, type Limits } from "./editions.js";
import { configuredPublicKeys, tokenHash, verifyLicense } from "./token.js";

export type LicenseState = "active" | "grace" | "none" | "suspended" | "revoked" | "expired" | "unverified";
export type Entitlements = {
  orgId: string;
  source: "license" | "plan_fallback";
  edition: Edition | null;
  licenseId: string | null;
  state: LicenseState;
  /** May NEW root work start? (Reads and in-flight work are never affected.) */
  canStartWork: boolean;
  features: Feature[];
  limits: Limits;
  warnings: string[];
};

export type OnlineValidator = (token: string) => Promise<{ status: "active" | "suspended" | "revoked" }>;
export type ResolveDeps = {
  db?: Pick<PrismaClient, "license" | "organization" | "licenseActivation">;
  now?: Date;
  deployment?: { mode: "hosted" | "self_hosted"; token?: string; installationId?: string; publicKeys?: Record<string, string>; validateOnline?: OnlineValidator; revalidateAfterMs?: number };
};

const DAY = 86_400_000;

export function deploymentFromEnv(): NonNullable<ResolveDeps["deployment"]> {
  return {
    mode: process.env.TM_DEPLOYMENT_MODE === "self_hosted" ? "self_hosted" : "hosted",
    token: process.env.TM_LICENSE_TOKEN?.trim() || undefined,
    installationId: process.env.TM_INSTALLATION_ID?.trim() || "default",
    publicKeys: configuredPublicKeys(),
    revalidateAfterMs: Number(process.env.TM_LICENSE_REVALIDATE_HOURS ?? 24) * 3_600_000,
  };
}

export async function resolveEntitlements(orgId: string, deps: ResolveDeps = {}): Promise<Entitlements> {
  const db = deps.db ?? prisma;
  const now = deps.now ?? new Date();
  const deployment = deps.deployment ?? deploymentFromEnv();
  const org = await db.organization.findUnique({ where: { id: orgId }, select: { plan: true } });
  const fallback = (state: LicenseState, warnings: string[] = []): Entitlements => {
    const spec = planFallback(org?.plan ?? "free");
    return { orgId, source: "plan_fallback", edition: null, licenseId: null, state, canStartWork: state === "none", features: spec.features, limits: spec.limits, warnings };
  };
  if (!org) return { ...fallback("none"), canStartWork: false, warnings: ["organization not found"] };

  const license = await db.license.findFirst({ where: { orgId }, orderBy: { createdAt: "desc" } });
  if (!license) return fallback("none");

  const spec = applyOverrides(EDITION_CATALOG[license.edition as Edition] ?? EDITION_CATALOG.developer, license.entitlementsJson);
  const base = { orgId, source: "license" as const, edition: license.edition as Edition, licenseId: license.id, features: spec.features, limits: { ...spec.limits, seats: license.seats ?? spec.limits.seats } };
  const result = (state: LicenseState, warnings: string[] = []): Entitlements => ({ ...base, state, canStartWork: state === "active" || state === "grace", warnings });

  if (license.status === "revoked") return result("revoked", [`license revoked${license.revokeReason ? `: ${license.revokeReason}` : ""}`]);
  if (license.status === "suspended") return result("suspended", ["license suspended"]);
  if (license.startsAt > now) return result("unverified", ["license not yet valid"]);
  const graceEnd = new Date(license.expiresAt.getTime() + license.graceDays * DAY);
  if (now > graceEnd) return result("expired", [`license expired ${license.expiresAt.toISOString()}`]);
  const expiryState: LicenseState = now > license.expiresAt ? "grace" : "active";
  const expiryWarnings = expiryState === "grace" ? [`license expired ${license.expiresAt.toISOString()}; grace period ends ${graceEnd.toISOString()}`] : [];

  if (deployment.mode !== "self_hosted") return result(expiryState, expiryWarnings);

  // Self-hosted: the installation's signed token must match this license and verify offline.
  if (!deployment.token || tokenHash(deployment.token) !== license.tokenHash) return result("unverified", ["installation license token missing or does not match the activated license"]);
  const verified = verifyLicense(deployment.token, deployment.publicKeys ?? {}, { now: Math.floor(now.getTime() / 1000), installationId: deployment.installationId });
  if (!verified.ok) return result("unverified", [`license token rejected: ${(verified as { reason: string }).reason}`]);
  if (verified.payload.orgId !== orgId) return result("unverified", ["license token belongs to a different organization"]);
  if (!deployment.validateOnline) return result(expiryState, expiryWarnings); // offline-only installation

  const activation = await db.licenseActivation.findUnique({ where: { licenseId_installationId: { licenseId: license.id, installationId: deployment.installationId ?? "default" } } });
  const fresh = activation?.lastValidatedAt && now.getTime() - activation.lastValidatedAt.getTime() < (deployment.revalidateAfterMs ?? DAY);
  if (fresh) return applyCached(activation!.lastResultJson);
  try {
    const online = await deployment.validateOnline(deployment.token);
    await db.licenseActivation.upsert({
      where: { licenseId_installationId: { licenseId: license.id, installationId: deployment.installationId ?? "default" } },
      update: { lastValidatedAt: now, lastResultJson: online, mode: "self_hosted" },
      create: { licenseId: license.id, installationId: deployment.installationId ?? "default", mode: "self_hosted", lastValidatedAt: now, lastResultJson: online },
    });
    return applyCached(online);
  } catch {
    // Validation outage: honour the last good validation for graceDays, then refuse new work only.
    const last = activation?.lastValidatedAt;
    if (last && now.getTime() - last.getTime() <= license.graceDays * DAY) {
      const cached = applyCached(activation!.lastResultJson);
      return { ...cached, warnings: [...cached.warnings, `license server unreachable; using validation from ${last.toISOString()} (grace ${license.graceDays}d)`] };
    }
    return result("unverified", ["license server unreachable and no recent successful validation within the grace period"]);
  }

  function applyCached(raw: unknown): Entitlements {
    const status = (raw as { status?: string } | null)?.status;
    if (status === "revoked") return result("revoked", ["license revoked (online validation)"]);
    if (status === "suspended") return result("suspended", ["license suspended (online validation)"]);
    return result(expiryState, expiryWarnings);
  }
}

export function hasFeature(e: Entitlements, f: Feature): boolean {
  return e.features.includes(f);
}
