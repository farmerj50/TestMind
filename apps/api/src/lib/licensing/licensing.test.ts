// License credentials + entitlement resolution (local DB; fixture orgs are created and removed).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../prisma.js";
import { generateDevKeyPair, signLicense, tokenHash, verifyLicense, type LicensePayload } from "./token.js";
import { resolveEntitlements } from "./entitlements.js";
import { applyOverrides, EDITION_CATALOG } from "./editions.js";
import { activateLicenseToken, issueLicense, renewLicense, setLicenseStatus } from "./admin.js";

const KEYS = generateDevKeyPair();
const OTHER = generateDevKeyPair();
const PUB = { k1: KEYS.publicKeyPem };
const now = Math.floor(Date.now() / 1000);
const DAY = 86_400_000;
const base: LicensePayload = { v: 1, licenseId: "lic", orgId: "org", edition: "team", seats: 5, entitlements: {}, nbf: now - 60, exp: now + 86400, graceDays: 7, kid: "k1" };
const actor = { type: "system" as const, id: "test" };
const orgs: string[] = [];
const OWNER = `lic-owner-${process.pid}`;

async function org(name: string) {
  const o = await prisma.organization.create({ data: { name, slug: `${name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, ownerId: OWNER, plan: "pro" } });
  orgs.push(o.id);
  return o.id;
}
before(async () => { await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } }); });
after(async () => {
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.license.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
});

test("signed license tokens verify offline; tampering, unknown keys, early use and wrong installation are rejected", () => {
  const token = signLicense(base, KEYS.privateKeyPem);
  assert.equal(verifyLicense(token, PUB).ok, true);
  const [pfx, body, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...base, seats: 9999 })).toString("base64url");
  assert.deepEqual(verifyLicense(`${pfx}.${forged}.${sig}`, PUB), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyLicense(signLicense(base, OTHER.privateKeyPem), PUB), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyLicense(signLicense({ ...base, kid: "k9" }, KEYS.privateKeyPem), PUB), { ok: false, reason: "unknown_key" });
  assert.deepEqual(verifyLicense(signLicense({ ...base, nbf: now + 3600 }, KEYS.privateKeyPem), PUB), { ok: false, reason: "not_yet_valid" });
  assert.deepEqual(verifyLicense(signLicense({ ...base, installationId: "inst-a" }, KEYS.privateKeyPem), PUB, { installationId: "inst-b" }), { ok: false, reason: "wrong_installation" });
  assert.deepEqual(verifyLicense("garbage", PUB), { ok: false, reason: "malformed" });
  assert.equal(verifyLicense(`${pfx}.${body}`, PUB).ok, false);
});

test("edition overrides add/remove features and adjust limits, ignoring invalid values", () => {
  const spec = applyOverrides(EDITION_CATALOG.developer, { features: { add: ["webhooks", "bogus"], remove: ["self_heal"] }, limits: { monthlyExecutions: 42, seats: -3, projects: null } });
  assert.ok(spec.features.includes("webhooks") && !spec.features.includes("self_heal") && !spec.features.includes("bogus" as any));
  assert.equal(spec.limits.monthlyExecutions, 42);
  assert.equal(spec.limits.seats, 1, "negative override ignored");
  assert.equal(spec.limits.projects, null);
});

test("unlicensed org keeps today's plan behaviour and has no machine API access", async () => {
  const id = await org("nolic");
  const e = await resolveEntitlements(id, { deployment: { mode: "hosted" } });
  assert.equal(e.source, "plan_fallback");
  assert.equal(e.state, "none");
  assert.equal(e.canStartWork, true);
  assert.ok(!e.features.includes("api_access"));
  assert.equal(e.limits.seats, null, "no seat cap is introduced for existing orgs");
});

test("activation, expiration with grace, suspension, reactivation, renewal and revocation", async () => {
  const id = await org("lifecycle");
  const { license, token } = await issueLicense({ orgId: id, edition: "team", seats: 3, expiresAt: new Date(Date.now() + 30 * DAY), graceDays: 5, signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor });
  assert.equal(license.tokenHash, tokenHash(token));
  const active = await resolveEntitlements(id, { deployment: { mode: "hosted" } });
  assert.equal(active.state, "active");
  assert.equal(active.limits.seats, 3);
  assert.ok(active.features.includes("api_access"));

  const inGrace = await resolveEntitlements(id, { now: new Date(Date.now() + 32 * DAY), deployment: { mode: "hosted" } });
  assert.equal(inGrace.state, "grace");
  assert.equal(inGrace.canStartWork, true);
  assert.match(inGrace.warnings[0], /grace period ends/);
  const expired = await resolveEntitlements(id, { now: new Date(Date.now() + 40 * DAY), deployment: { mode: "hosted" } });
  assert.equal(expired.state, "expired");
  assert.equal(expired.canStartWork, false);

  await setLicenseStatus({ licenseId: license.id, status: "suspended", actor });
  assert.equal((await resolveEntitlements(id, { deployment: { mode: "hosted" } })).state, "suspended");
  await setLicenseStatus({ licenseId: license.id, status: "active", actor });
  assert.equal((await resolveEntitlements(id, { deployment: { mode: "hosted" } })).state, "active");

  const renewed = await renewLicense({ licenseId: license.id, expiresAt: new Date(Date.now() + 365 * DAY), signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor });
  assert.notEqual(renewed.token, token);
  assert.equal((await resolveEntitlements(id, { now: new Date(Date.now() + 40 * DAY), deployment: { mode: "hosted" } })).state, "active");

  await setLicenseStatus({ licenseId: license.id, status: "revoked", reason: "contract ended", actor });
  const revoked = await resolveEntitlements(id, { deployment: { mode: "hosted" } });
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.canStartWork, false);
  await assert.rejects(renewLicense({ licenseId: license.id, expiresAt: new Date(Date.now() + 400 * DAY), signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor }), /revoked/);
  const audit = (await prisma.orgAuditEvent.findMany({ where: { orgId: id }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
  assert.deepEqual(audit, ["license.issued", "license.suspended", "license.reactivated", "license.renewed", "license.revoked"]);
  assert.ok(!JSON.stringify(await prisma.orgAuditEvent.findMany({ where: { orgId: id } })).includes(token), "the token never enters the audit trail");
});

test("self-hosted: offline verification, validation outage within grace, beyond grace, and online revocation", async () => {
  const id = await org("selfhosted");
  const { license, token } = await issueLicense({ orgId: id, edition: "enterprise", expiresAt: new Date(Date.now() + 90 * DAY), graceDays: 3, installationId: "inst-1", signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor });
  const dep = (validateOnline?: any, extra: Record<string, unknown> = {}) => ({ mode: "self_hosted" as const, token, installationId: "inst-1", publicKeys: PUB, revalidateAfterMs: 0, ...(validateOnline ? { validateOnline } : {}), ...extra });

  assert.equal((await resolveEntitlements(id, { deployment: dep() })).state, "active", "offline-only installation");
  assert.equal((await resolveEntitlements(id, { deployment: { ...dep(), token: signLicense({ ...base, orgId: id }, OTHER.privateKeyPem) } })).state, "unverified", "foreign token");
  assert.equal((await resolveEntitlements(id, { deployment: { ...dep(), installationId: "inst-2" } })).state, "unverified", "token bound to another installation");

  // Never validated + server unreachable -> new work refused.
  const down = async () => { throw new Error("ECONNREFUSED"); };
  const never = await resolveEntitlements(id, { deployment: dep(down) });
  assert.equal(never.state, "unverified");
  assert.equal(never.canStartWork, false);

  // A successful validation is cached; an outage inside the grace window keeps working.
  assert.equal((await resolveEntitlements(id, { deployment: dep(async () => ({ status: "active" })) })).state, "active");
  const outage = await resolveEntitlements(id, { now: new Date(Date.now() + 2 * DAY), deployment: dep(down) });
  assert.equal(outage.state, "active");
  assert.ok(outage.warnings.some((w) => /unreachable/.test(w)));
  const tooLong = await resolveEntitlements(id, { now: new Date(Date.now() + 4 * DAY), deployment: dep(down) });
  assert.equal(tooLong.state, "unverified");
  assert.equal(tooLong.canStartWork, false);

  assert.equal((await resolveEntitlements(id, { deployment: dep(async () => ({ status: "revoked" })) })).state, "revoked", "online revocation honoured");

  // Importing the token on a self-hosted install is idempotent.
  const again = await activateLicenseToken({ token, publicKeys: PUB, installationId: "inst-1", actor });
  assert.equal(again.id, license.id);
  await assert.rejects(activateLicenseToken({ token: token.slice(0, -4) + "AAAA", publicKeys: PUB, installationId: "inst-1", actor }), /rejected/);
});
