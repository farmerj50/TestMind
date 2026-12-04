// Focused authorization/integration tests for four fixed defects:
//   1. POST /operator/jobs had no project-ownership check
//   2. GET /tm/run/stream had no project-ownership check
//   3. Operator security jobs without a human requester skipped the human approval gate
//   4. Email invitations wrote invalid "pending:<email>" member rows (FK violation) and could not be claimed
// Routes run on a bare Fastify instance; identity is injected the way @clerk/fastify exposes it (req.auth).
// Owner "allowed" paths are proven without publishing to the live local queue: the project's org has a
// suspended license under TM_LICENSING_MODE=enforce, so the request passes authorization, reaches the
// admission gate and is refused there (nothing is published).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

process.env.TM_LICENSING_MODE = "enforce";
const { prisma } = await import("../prisma.js");
const { default: operatorRoutes } = await import("./operator.js");
const { default: orgRoutes } = await import("./orgs.js");
const { default: testmindRoutes } = await import("../testmind/routes.js");
const { securityApprovalRequester } = await import("../lib/security-job-approval.js");
const { jobAccessDecision } = await import("../lib/authz/job-access.js");
const { generateDevKeyPair } = await import("../lib/licensing/token.js");
const { issueLicense, setLicenseStatus } = await import("../lib/licensing/admin.js");

const PID = process.pid;
const U = { OWNER: `dfx-owner-${PID}`, OTHER: `dfx-other-${PID}`, INVITEE: `dfx-invitee-${PID}`, IMPOSTOR: `dfx-impostor-${PID}`, MEMBER: `dfx-member-${PID}` };
const F: Record<string, any> = {};
const EMAILS: Record<string, string[]> = { [U.INVITEE]: ["new.person@example.test"], [U.IMPOSTOR]: [] };
let app: FastifyInstance;

before(async () => {
  for (const id of Object.values(U)) await prisma.user.upsert({ where: { id }, update: {}, create: { id } });
  F.org = (await prisma.organization.create({ data: { name: "Defects", slug: `dfx-${PID}`, ownerId: U.OWNER, members: { create: [{ userId: U.OWNER, role: "owner" }, { userId: U.MEMBER, role: "member" }] } } })).id;
  const keys = generateDevKeyPair();
  F.license = (await issueLicense({ orgId: F.org, edition: "team", seats: 4, expiresAt: new Date(Date.now() + 30 * 86_400_000), signingKeyPem: keys.privateKeyPem, kid: "k1", actor: { type: "system", id: "test" } })).license.id;
  F.ownProject = (await prisma.project.create({ data: { name: "own", repoUrl: "https://app.example.test", ownerId: U.OWNER, orgId: F.org } })).id;
  F.foreignProject = (await prisma.project.create({ data: { name: "foreign", repoUrl: "https://app.example.test", ownerId: U.OTHER } })).id;
  app = Fastify();
  app.addHook("onRequest", async (req) => { (req as any).auth = { userId: (req.headers["x-test-user"] as string) || null }; });
  await app.register(operatorRoutes);
  await app.register(orgRoutes, { verifiedEmails: async (userId: string) => EMAILS[userId] ?? [] });
  await app.register(testmindRoutes, { prefix: "/tm" });
  await app.ready();
});

after(async () => {
  await app?.close();
  const projects = [F.ownProject, F.foreignProject];
  await prisma.usageReservation.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.usageCounter.deleteMany({ where: { orgId: F.org } });
  await prisma.operatorJob.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: F.org } });
  await prisma.organization.deleteMany({ where: { id: F.org } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(U) } } });
  await prisma.$disconnect();
});

const as = (user: string | null, method: string, url: string, payload?: unknown) => app.inject({ method: method as any, url, headers: user ? { "x-test-user": user } : {}, ...(payload !== undefined ? { payload: payload as any } : {}) });

test("1. POST /operator/jobs refuses projects the caller does not own (404, no job created)", async () => {
  assert.equal((await as(null, "POST", "/operator/jobs", { projectId: F.ownProject })).statusCode, 401);
  const before = await prisma.operatorJob.count({ where: { projectId: F.foreignProject } });
  const r = await as(U.OWNER, "POST", "/operator/jobs", { projectId: F.foreignProject, type: "qa" });
  assert.equal(r.statusCode, 404);
  assert.equal(await prisma.operatorJob.count({ where: { projectId: F.foreignProject } }), before, "no job on someone else's project");
  assert.equal((await as(U.OWNER, "POST", "/operator/jobs", { projectId: "cdoesnotexist000000000000a", type: "qa" })).statusCode, 404);
  // Owner passes authorization; the suspended license then stops the start at admission (nothing published).
  await setLicenseStatus({ licenseId: F.license, status: "suspended", actor: { type: "system", id: "test" } });
  try {
    const own = await as(U.OWNER, "POST", "/operator/jobs", { projectId: F.ownProject, type: "qa" });
    assert.equal(own.statusCode, 403, own.body);
    const job = await prisma.operatorJob.findFirst({ where: { projectId: F.ownProject }, orderBy: { createdAt: "desc" } });
    assert.equal(job!.requestedBy, U.OWNER);
    assert.match(job!.error ?? "", /LICENSE_INACTIVE/);
  } finally {
    await setLicenseStatus({ licenseId: F.license, status: "active", actor: { type: "system", id: "test" } });
  }
});

test("2. GET /tm/run/stream refuses a projectId the caller does not own", async () => {
  const q = (pid: string) => `/tm/run/stream?baseUrl=${encodeURIComponent("https://example.com")}&projectId=${pid}`;
  assert.equal((await as(null, "GET", q(F.ownProject))).statusCode, 401);
  const foreign = await as(U.OWNER, "GET", q(F.foreignProject));
  assert.equal(foreign.statusCode, 404);
  assert.equal(foreign.json().error, "Project not found");
  assert.equal((await as(U.OWNER, "GET", q("cdoesnotexist000000000000b"))).statusCode, 404);
  await setLicenseStatus({ licenseId: F.license, status: "suspended", actor: { type: "system", id: "test" } });
  try {
    const own = await as(U.OWNER, "GET", q(F.ownProject));
    assert.equal(own.statusCode, 403, "owner passes authorization and is stopped by admission, before any test runs");
    assert.equal(own.json().code, "LICENSE_INACTIVE");
  } finally {
    await setLicenseStatus({ licenseId: F.license, status: "active", actor: { type: "system", id: "test" } });
  }
});

test("3. security jobs needing approval are gated with or without a human requester; owners can approve ownerless jobs", () => {
  assert.equal(securityApprovalRequester(true, { requestedBy: "user_1" }), "user_1");
  assert.equal(securityApprovalRequester(true, { requestedBy: null }), "system", "legacy/system job is gated (was: ran with no approval)");
  assert.equal(securityApprovalRequester(true, { requestedBy: null, actorType: "service" }), "service");
  assert.equal(securityApprovalRequester(false, { requestedBy: null }), null, "no gate when the scan does not need approval");
  const worker = fs.readFileSync(path.resolve("src/runner/operator-worker.ts"), "utf8");
  assert.match(worker, /const approvalRequester = securityApprovalRequester\(needsSecurityApproval, opJob\);\s+if \(approvalRequester\) \{/);
  assert.doesNotMatch(worker, /needsSecurityApproval && opJob\.requestedBy/, "the old requester-only condition is gone");
  // Who can resolve the gate on an ownerless job: the project owner / org admin - not strangers.
  const job = { requestedBy: null, projectId: "p" };
  const project = { ownerId: U.OWNER, orgId: F.org };
  assert.equal(jobAccessDecision(U.OWNER, job, project, null, "operator"), true);
  assert.equal(jobAccessDecision(U.OTHER, job, project, "admin", "operator"), true);
  assert.equal(jobAccessDecision(U.OTHER, job, project, "member", "operator"), false);
  assert.equal(jobAccessDecision(U.OTHER, job, project, null, "operator"), false);
  // Human-created jobs: unchanged rule.
  assert.equal(jobAccessDecision(U.OWNER, { requestedBy: U.MEMBER, projectId: "p" }, project, "owner", "operator"), false);
});

test("4. email invitations: created without FK errors, shown as pending, seat-counted, verified-email acceptance, single use, revocable", async () => {
  const slug = `dfx-${PID}`;
  assert.equal((await as(U.MEMBER, "POST", `/orgs/${slug}/members`, { inviteEmail: "x@example.test", role: "member" })).statusCode, 403, "members cannot invite");
  const created = await as(U.OWNER, "POST", `/orgs/${slug}/members`, { inviteEmail: "New.Person@Example.test", role: "admin" });
  assert.equal(created.statusCode, 201, created.body);
  const inv = created.json();
  assert.equal(inv.pending, true);
  assert.equal(inv.inviteEmail, "new.person@example.test");
  assert.match(inv.inviteToken, /^tminv_/);
  assert.equal(await prisma.organizationMember.count({ where: { orgId: F.org, userId: { startsWith: "pending:" } } }), 0, "no invalid member rows");
  assert.equal((await as(U.OWNER, "POST", `/orgs/${slug}/members`, { inviteEmail: "new.person@example.test" })).statusCode, 409, "one active invite per email");

  const detail = await as(U.OWNER, "GET", `/orgs/${slug}`);
  const pendingRow = detail.json().members.find((m: any) => m.pending);
  assert.equal(pendingRow.userId, "pending:new.person@example.test", "web UI display contract preserved");
  assert.ok(!detail.body.includes(inv.inviteToken), "token never listed");

  // Seats: owner + member + 1 invite = 3 of 4 used; a 2nd invite fits, a 3rd is refused (enforce).
  assert.equal((await as(U.OWNER, "POST", `/orgs/${slug}/members`, { inviteEmail: "second@example.test" })).statusCode, 201);
  const third = await as(U.OWNER, "POST", `/orgs/${slug}/members`, { inviteEmail: "third@example.test" });
  assert.equal(third.statusCode, 403);
  assert.equal(third.json().code, "SEAT_LIMIT");

  // Acceptance needs a signed-in user whose VERIFIED email matches.
  assert.equal((await as(null, "POST", "/orgs/invites/accept", { token: inv.inviteToken })).statusCode, 401);
  assert.equal((await as(U.IMPOSTOR, "POST", "/orgs/invites/accept", { token: inv.inviteToken })).json().code, "email_mismatch");
  assert.equal((await as(U.INVITEE, "POST", "/orgs/invites/accept", { token: "tminv_wrongwrongwrongwrongwrong" })).statusCode, 404);
  const results = await Promise.all([1, 2, 3].map(() => as(U.INVITEE, "POST", "/orgs/invites/accept", { token: inv.inviteToken })));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 404, 404], "single use under concurrency");
  const member = await prisma.organizationMember.findUnique({ where: { orgId_userId: { orgId: F.org, userId: U.INVITEE } } });
  assert.equal(member!.role, "admin");

  // Revoke via the existing "remove member" action on the pending entry.
  const second = (await as(U.OWNER, "GET", `/orgs/${slug}`)).json().members.find((m: any) => m.inviteEmail === "second@example.test" && m.pending);
  const del = await as(U.OWNER, "DELETE", `/orgs/${slug}/members/${second.id}`);
  assert.equal(del.json().revokedInvite, true);
  assert.ok(!(await as(U.OWNER, "GET", `/orgs/${slug}`)).json().members.some((m: any) => m.inviteEmail === "second@example.test" && m.pending));
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: F.org, action: { in: ["org.invite_accepted", "org.invite_revoked"] } } }), 2);

  assert.equal(await prisma.organizationInvite.count({ where: { orgId: F.org, email: "third@example.test" } }), 0, "a seat-refused invite is never created");

  // Expired invites cannot be accepted (and stop holding a seat).
  EMAILS[U.MEMBER] = ["late@example.test"];
  const late = (await as(U.OWNER, "POST", `/orgs/${slug}/members`, { inviteEmail: "late@example.test" })).json();
  await prisma.organizationInvite.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await as(U.MEMBER, "POST", "/orgs/invites/accept", { token: late.inviteToken })).statusCode, 404);
});
