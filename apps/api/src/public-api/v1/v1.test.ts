// /v1 end-to-end on a bare Fastify instance (no Clerk), local DB fixtures, fake queue publisher.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

process.env.TM_API_KEY_PEPPER ??= "test-pepper-0123456789abcdef";
const { prisma } = await import("../../prisma.js");
const { default: publicApiV1 } = await import("./plugin.js");
const { memoryRateLimiter } = await import("./http.js");
const { generateDevKeyPair } = await import("../../lib/licensing/token.js");
const { issueLicense, setLicenseStatus, createServicePrincipal, grantProject, issueApiKey, revokeApiKey, disableServicePrincipal } = await import("../../lib/licensing/admin.js");
const { canAccessOperatorJob } = await import("../../lib/authz/job-access.js");
const { SCOPES } = await import("../../lib/authz/principal.js");

const KEYS = generateDevKeyPair();
process.env.TM_LICENSE_PUBLIC_KEYS = JSON.stringify({ k1: KEYS.publicKeyPem });
const DAY = 86_400_000;
const PID = process.pid;
const actor = { type: "system" as const, id: "test" };
const U = { A: `v1-owner-a-${PID}`, B: `v1-owner-b-${PID}`, ADMIN: `v1-admin-${PID}`, STRANGER: `v1-stranger-${PID}` };
const F: Record<string, any> = {};
const published: any[] = [];
const cancelCalls: string[] = [];
const routes: Array<[string, string]> = [];
const MISSING_DEP = "Error: Cannot find module './fixtures'\nRequire stack:\n- /suite/qe/contacts.qe.spec.ts";

let app: FastifyInstance;
async function build(opts: Record<string, unknown> = {}) {
  const a = Fastify();
  await a.register(publicApiV1, {
    prefix: "/v1", rateLimiter: memoryRateLimiter(), rateLimitPerMinute: 10_000,
    publisher: { publish: async (s: any) => { published.push(s); }, exists: async () => false },
    cancelDeps: { setCancelKey: async () => {}, removeQueuedRun: async () => {}, removeQueuedJob: async (id: string) => { cancelCalls.push(id); } },
    onRoute: (m: string, u: string) => routes.push([m, u]),
    ...opts,
  } as any);
  await a.ready();
  return a;
}
const call = (token: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url: `/v1${url}`, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { payload: body as any } : {}) });
const idem = (k: string) => ({ "idempotency-key": `key-${k}-${PID}` });

async function org(name: string, license?: { edition: "developer" | "team"; limits?: Record<string, number> }) {
  const o = await prisma.organization.create({ data: { name, slug: `v1-${name}-${PID}`, ownerId: U.A } });
  if (license) await issueLicense({ orgId: o.id, edition: license.edition, expiresAt: new Date(Date.now() + 30 * DAY), entitlements: license.limits ? { limits: license.limits } : {}, signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor });
  return o.id;
}
async function principal(orgId: string, scopes: readonly string[], grants: Array<[string, string[]]>) {
  const sp = await createServicePrincipal({ orgId, name: `sp-${Math.random().toString(36).slice(2, 7)}`, scopes: [...scopes], actor });
  for (const [projectId, perms] of grants) await grantProject({ principalId: sp.id, projectId, permissions: perms, actor });
  const key = await issueApiKey({ principalId: sp.id, orgId, actor });
  return { id: sp.id, token: key.token, keyId: key.id };
}

before(async () => {
  for (const id of Object.values(U)) await prisma.user.upsert({ where: { id }, update: {}, create: { id } });
  F.orgA = await org("a", { edition: "team" });
  F.orgB = await org("b", { edition: "team" });
  F.orgC = await org("c", { edition: "team", limits: { monthlyExecutions: 1 } });
  F.orgD = await org("d"); // unlicensed -> no api_access
  F.orgE = await org("e", { edition: "team" });
  await prisma.organizationMember.create({ data: { orgId: F.orgA, userId: U.ADMIN, role: "admin" } });
  const proj = async (name: string, orgId: string | null, owner = U.A) => (await prisma.project.create({ data: { name, repoUrl: "https://app.example.test", ownerId: owner, orgId } })).id;
  F.A1 = await proj("A1", F.orgA); F.A2 = await proj("A2", F.orgA); F.B1 = await proj("B1", F.orgB, U.B); F.C1 = await proj("C1", F.orgC); F.D1 = await proj("D1", F.orgD); F.E1 = await proj("E1", F.orgE);
  F.UO = await proj("user-owned", null);
  F.suiteA = (await prisma.curatedSuite.create({ data: { projectId: F.A1, name: `s-${PID}`, rootRel: `project-${F.A1}/s` } })).id;

  // Existing work in each project (created by humans), with runs/results/artifacts.
  const seedJob = async (projectId: string, owner: string) => {
    const job = await prisma.operatorJob.create({ data: { projectId, type: "qa", status: "failed", requestedBy: owner, startedAt: new Date(), finishedAt: new Date(), contextJson: {} } });
    const run = await prisma.testRun.create({ data: { projectId, status: "failed", startedAt: new Date(), finishedAt: new Date(), summary: JSON.stringify({ passed: 1, failed: 1 }) } });
    await prisma.operatorTask.create({ data: { jobId: job.id, type: "execute", status: "failed", testRunId: run.id, startedAt: new Date(), finishedAt: new Date() } });
    const tcFail = await prisma.testCase.create({ data: { projectId, title: `contacts <check> & "quote" ${PID}`, key: `k-fail-${projectId}` } });
    const tcPass = await prisma.testCase.create({ data: { projectId, title: `home loads ${PID}`, key: `k-pass-${projectId}` } });
    const failed = await prisma.testResult.create({ data: { runId: run.id, testCaseId: tcFail.id, status: "failed", message: MISSING_DEP } });
    await prisma.testResult.create({ data: { runId: run.id, testCaseId: tcPass.id, status: "passed", durationMs: 1200 } });
    const art = await prisma.operatorArtifact.create({ data: { jobId: job.id, type: "screenshot", testRunId: run.id, path: "shot.png", metaJson: { stage: "execute", url: "https://signed.example/secret?sig=abc" } } });
    return { job: job.id, run: run.id, failed: failed.id, artifact: art.id };
  };
  F.wA = await seedJob(F.A1, U.A);
  F.wB = await seedJob(F.B1, U.B);
  F.wA2 = await seedJob(F.A2, U.A);
  F.wU = await seedJob(F.UO, U.A);

  F.pA = await principal(F.orgA, SCOPES, [[F.A1, ["manage"]]]);
  F.pRead = await principal(F.orgA, ["projects:read", "executions:read", "executions:write"], [[F.A1, ["read"]]]);
  F.pNoWrite = await principal(F.orgA, ["projects:read", "executions:read"], [[F.A1, ["manage"]]]);
  F.pB = await principal(F.orgB, SCOPES, [[F.B1, ["manage"]]]);
  F.pC = await principal(F.orgC, SCOPES, [[F.C1, ["manage"]]]);
  F.pD = await principal(F.orgD, SCOPES, [[F.D1, ["manage"]]]);
  F.pE = await principal(F.orgE, SCOPES, [[F.E1, ["manage"]]]);
  F.revoked = await principal(F.orgA, SCOPES, [[F.A1, ["manage"]]]);
  await revokeApiKey({ keyId: F.revoked.keyId, orgId: F.orgA, actor });
  F.disabled = await principal(F.orgA, SCOPES, [[F.A1, ["manage"]]]);
  await disableServicePrincipal({ principalId: F.disabled.id, orgId: F.orgA, actor });
  F.expired = await principal(F.orgA, SCOPES, [[F.A1, ["manage"]]]);
  await prisma.apiKey.update({ where: { id: F.expired.keyId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  app = await build();
});

after(async () => {
  await app?.close();
  const orgs = [F.orgA, F.orgB, F.orgC, F.orgD, F.orgE].filter(Boolean);
  const projects = [F.A1, F.A2, F.B1, F.C1, F.D1, F.E1, F.UO].filter(Boolean);
  const principals = await prisma.servicePrincipal.findMany({ where: { orgId: { in: orgs } }, select: { id: true } });
  await prisma.idempotencyRecord.deleteMany({ where: { principalId: { in: principals.map((p) => p.id) } } });
  await prisma.testHealingAttempt.deleteMany({ where: { run: { projectId: { in: projects } } } });
  await prisma.usageReservation.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.usageCounter.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.operatorArtifact.deleteMany({ where: { job: { projectId: { in: projects } } } });
  await prisma.operatorApproval.deleteMany({ where: { job: { projectId: { in: projects } } } });
  await prisma.operatorTask.deleteMany({ where: { job: { projectId: { in: projects } } } });
  await prisma.operatorJob.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.testResult.deleteMany({ where: { run: { projectId: { in: projects } } } });
  await prisma.testRun.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.testCase.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.curatedSuite.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } }); // cascades principals, keys, grants, licenses, members
  await prisma.user.deleteMany({ where: { id: { in: Object.values(U) } } });
  await prisma.$disconnect();
});

test("authentication: missing, malformed, wrong-secret, revoked, expired and disabled credentials are refused without echoing the token", async () => {
  // Replace the secret by position: tm_ + 16-char prefix + _ . (A regex on the last "_" fails when
  // a base64url secret itself ends in "_", which made this case flaky about 1 run in 64.)
  const wrongSecret = F.pA.token.slice(0, "tm_".length + 16 + 1) + "x".repeat(48);
  assert.notEqual(wrongSecret, F.pA.token);
  for (const t of [null, "nope", wrongSecret, F.revoked.token, F.expired.token, F.disabled.token]) {
    const r = await call(t, "GET", "/projects");
    assert.equal(r.statusCode, 401, String(t).slice(0, 12));
    assert.equal(r.json().error.code, "unauthorized");
    if (t) assert.ok(!r.body.includes(t));
  }
  const ok = await call(F.pA.token, "GET", "/projects");
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers["testmind-api-version"], "2026-12-01");
});

test("scopes, licensed API access, and license state gate every request", async () => {
  assert.equal((await call(F.pNoWrite.token, "POST", `/projects/${F.A1}/executions`, {}, idem("noscope"))).json().error.code, "insufficient_scope");
  assert.equal((await call(F.pD.token, "GET", "/projects")).json().error.code, "feature_not_entitled", "unlicensed org has no machine API");
  const lic = await prisma.license.findFirst({ where: { orgId: F.orgE } });
  await setLicenseStatus({ licenseId: lic!.id, status: "revoked", reason: "test", actor });
  assert.equal((await call(F.pE.token, "GET", "/projects")).json().error.code, "license_inactive");
});

test("isolation: another org's, an ungranted, and a user-owned project are indistinguishable from missing - across direct and indirect IDs", async () => {
  const listed = (await call(F.pA.token, "GET", "/projects")).json().projects.map((p: any) => p.id);
  assert.deepEqual(listed, [F.A1]);
  const shapes = new Set<string>();
  const probe = async (method: string, url: string, body?: unknown) => {
    const r = await call(F.pA.token, method, url, body, idem(`iso-${Math.random()}`));
    assert.equal(r.statusCode, 404, `${method} ${url} -> ${r.statusCode} ${r.body.slice(0, 120)}`);
    const { requestId, ...rest } = r.json().error;
    shapes.add(JSON.stringify(rest));
  };
  for (const w of [F.wB, F.wA2, F.wU, { job: "cnonexistent0000000000000x", run: "x", failed: "x" }]) {
    await probe("GET", `/executions/${w.job}`);
    await probe("GET", `/executions/${w.job}/results`);
    await probe("GET", `/executions/${w.job}/evidence`);
    await probe("GET", `/executions/${w.job}/events`);
    await probe("GET", `/qe-runs/${w.job}`);
    await probe("POST", `/executions/${w.job}/cancel`);
    await probe("POST", `/executions/${w.job}/retry`);
    await probe("POST", `/executions/${w.job}/repairs`, { testResultId: w.failed });
  }
  for (const p of [F.B1, F.A2, F.UO, "cnonexistent0000000000000y"]) {
    for (const sub of ["", "/knowledge", "/coverage", "/defects"]) await probe("GET", `/projects/${p}${sub}`);
    await probe("POST", `/projects/${p}/executions`, {});
    await probe("POST", `/projects/${p}/requirements`, { text: "As a user I want things" });
  }
  // An indirect ID of another org smuggled into an own-project request is also concealed.
  await probe("POST", `/executions/${F.wA.job}/repairs`, { testResultId: F.wB.failed });
  assert.equal(shapes.size, 1, `all denials identical: ${[...shapes].join(" | ")}`);
});

test("grant permissions and org attachment are re-checked on every request", async () => {
  assert.equal((await call(F.pRead.token, "GET", `/executions/${F.wA.job}`)).statusCode, 200);
  assert.equal((await call(F.pRead.token, "POST", `/projects/${F.A1}/executions`, {}, idem("readonly"))).statusCode, 404, "read grant cannot execute");
  await prisma.project.update({ where: { id: F.A1 }, data: { orgId: null } });
  try {
    assert.equal((await call(F.pA.token, "GET", `/projects/${F.A1}`)).statusCode, 404, "detached project is no longer reachable");
  } finally {
    await prisma.project.update({ where: { id: F.A1 }, data: { orgId: F.orgA } });
  }
});

test("executions: service attribution, same-transaction admission, outbox publication, audit", async () => {
  assert.equal((await call(F.pA.token, "POST", `/projects/${F.A1}/executions`, { suiteId: F.suiteA })).json().error.code, "idempotency_key_required");
  assert.equal((await call(F.pA.token, "POST", `/projects/${F.A1}/executions`, { suiteId: "cforeignsuite000000000000z" }, idem("badsuite"))).statusCode, 404);
  const before = published.length;
  const r = await call(F.pA.token, "POST", `/projects/${F.A1}/executions`, { suiteId: F.suiteA }, idem("exec1"));
  assert.equal(r.statusCode, 202);
  const id = r.json().execution.id;
  const job = await prisma.operatorJob.findUnique({ where: { id } });
  assert.equal(job!.actorType, "service");
  assert.equal(job!.actorId, F.pA.id);
  assert.equal(job!.requestedBy, null, "never impersonates a human");
  assert.equal((job!.contextJson as any).suiteId, F.suiteA);
  const res = await prisma.usageReservation.findMany({ where: { sourceId: id } });
  assert.equal(res.length, 1);
  assert.equal(res[0].publishState, "published");
  assert.equal(res[0].actorType, "service");
  assert.equal(published.length, before + 1);
  assert.ok(await prisma.orgAuditEvent.count({ where: { orgId: F.orgA, actorType: "service", actorId: F.pA.id, action: { startsWith: "api.post" } } }) >= 1);
  F.execId = id;
});

test("idempotency: replay returns the same resource; a different body is rejected; concurrent duplicates create exactly one job", async () => {
  const before = published.length;
  const replay = await call(F.pA.token, "POST", `/projects/${F.A1}/executions`, { suiteId: F.suiteA }, idem("exec1"));
  assert.equal(replay.statusCode, 202);
  assert.equal(replay.json().execution.id, F.execId);
  assert.equal(replay.headers["idempotent-replayed"], "true");
  assert.equal(published.length, before, "a replay never republishes");
  assert.equal((await call(F.pA.token, "POST", `/projects/${F.A1}/executions`, { objective: "different" }, idem("exec1"))).json().error.code, "idempotency_key_reused");

  const jobsBefore = await prisma.operatorJob.count({ where: { projectId: F.A1 } });
  const rs = await Promise.all(Array.from({ length: 6 }, () => call(F.pA.token, "POST", `/projects/${F.A1}/executions`, { suiteId: F.suiteA }, idem("conc"))));
  assert.equal(await prisma.operatorJob.count({ where: { projectId: F.A1 } }), jobsBefore + 1, "exactly one job");
  const codes = rs.map((r) => r.statusCode);
  assert.ok(codes.every((c) => c === 202 || c === 409), codes.join(","));
  const ids = new Set(rs.filter((r) => r.statusCode === 202).map((r) => r.json().execution.id));
  assert.equal(ids.size, 1, "every success refers to the same execution");
  assert.equal(await prisma.usageReservation.count({ where: { sourceId: [...ids][0] } }), 1, "one reservation");
});

test("quota: the API always enforces; a blocked request leaves no work row and is audited", async () => {
  const ok = await call(F.pC.token, "POST", `/projects/${F.C1}/executions`, {}, idem("c1"));
  assert.equal(ok.statusCode, 202);
  const blocked = await call(F.pC.token, "POST", `/projects/${F.C1}/executions`, {}, idem("c2"));
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.json().error.code, "entitlement_limit");
  assert.equal(await prisma.operatorJob.count({ where: { projectId: F.C1 } }), 1, "rolled back - no orphan job");
  assert.equal(await prisma.idempotencyRecord.count({ where: { key: `key-c2-${PID}` } }), 0, "a blocked attempt does not burn the key");
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: F.orgC, action: "entitlement.blocked" } }), 1);
});

test("cancel before start releases quota immediately; retry is new counted work", async () => {
  const c = await call(F.pA.token, "POST", `/executions/${F.execId}/cancel`);
  assert.equal(c.statusCode, 200);
  assert.ok(cancelCalls.includes(F.execId), "queued job removed");
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: F.execId } }))!.status, "released");
  assert.equal((await call(F.pA.token, "POST", `/executions/${F.execId}/cancel`)).statusCode, 409);
  const retry = await call(F.pA.token, "POST", `/executions/${F.execId}/retry`, undefined, idem("retry1"));
  assert.equal(retry.statusCode, 202);
  assert.equal(retry.json().execution.retryOf, F.execId);
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: retry.json().execution.id } }))!.units, 1);
});

test("results (JSON and JUnit), evidence references without raw URLs, and events", async () => {
  const j = (await call(F.pA.token, "GET", `/executions/${F.wA.job}/results`)).json();
  assert.equal(j.results.length, 2);
  const x = await call(F.pA.token, "GET", `/executions/${F.wA.job}/results?format=junit`);
  assert.match(String(x.headers["content-type"]), /xml/);
  assert.match(x.body, /<testsuites name="testmind" tests="2" failures="1"/);
  assert.match(x.body, /contacts &lt;check&gt; &amp; &quot;quote&quot;/, "XML-escaped");
  const ev = (await call(F.pA.token, "GET", `/executions/${F.wA.job}/evidence`)).json();
  assert.equal(ev.artifacts[0].type, "screenshot");
  assert.ok(!JSON.stringify(ev).includes("signed.example"), "raw/signed storage URLs never exposed");
  const events = (await call(F.pA.token, "GET", `/executions/${F.wA.job}/events`)).json();
  assert.ok(events.events.some((e: any) => e.type === "test_run.finished"));
});

test("repair requests go through the dependency-aware gate (a missing module is escalated, never patched)", async () => {
  const r = await call(F.pA.token, "POST", `/executions/${F.wA.job}/repairs`, { testResultId: F.wA.failed }, idem("repair1"));
  assert.equal(r.statusCode, 202);
  assert.deepEqual(r.json().repair, { status: "blocked", reason: "not_repairable_missing_dependency" });
});

test("rate limiting returns 429 with Retry-After", async () => {
  const limited = await build({ rateLimitPerMinute: 2 });
  try {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push(await limited.inject({ method: "GET", url: "/v1/projects", headers: { authorization: `Bearer ${F.pB.token}` } }));
    assert.deepEqual(codes.map((c) => c.statusCode), [200, 200, 429]);
    assert.ok(Number(codes[2].headers["retry-after"]) >= 1);
  } finally { await limited.close(); }
});

test("autonomous QE respects the server kill switch for machine callers", async () => {
  const r = await call(F.pA.token, "POST", `/projects/${F.A1}/analyses`, { inputKind: "app_url", input: "https://example.com" }, idem("qe1"));
  if (process.env.TM_AUTONOMOUS_QA_ENABLED === "true" || process.env.TM_AUTONOMOUS_QA_ENABLED === "1") {
    assert.ok([202, 400].includes(r.statusCode), r.body);
    if (r.statusCode === 202) {
      const job = await prisma.operatorJob.findUnique({ where: { id: r.json().qeRun.id } });
      assert.equal((job!.contextJson as any).qe.planReview, true);
      assert.equal(job!.actorType, "service");
      assert.equal((await call(F.pA.token, "POST", `/qe-runs/${job!.id}/cancel`)).statusCode, 200);
    }
  } else {
    assert.equal(r.json().error.code, "autonomous_qa_disabled");
  }
});

test("licensing endpoints: entitlements and validation scoped to the caller's org", async () => {
  const e = (await call(F.pA.token, "GET", "/entitlements")).json();
  assert.equal(e.edition, "team");
  assert.ok(e.features.includes("api_access"));
  const { issueLicense: issue } = await import("../../lib/licensing/admin.js");
  const own = await issue({ orgId: F.orgA, edition: "team", expiresAt: new Date(Date.now() + 10 * DAY), signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor });
  assert.equal((await call(F.pA.token, "POST", "/licenses/validate", { token: own.token })).json().valid, true);
  const foreign = await issue({ orgId: F.orgB, edition: "team", expiresAt: new Date(Date.now() + 10 * DAY), signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor });
  assert.equal((await call(F.pA.token, "POST", "/licenses/validate", { token: foreign.token })).statusCode, 404);
  assert.equal((await call(F.pA.token, "POST", "/licenses/validate", { token: "tmlic1.garbage.garbage-signature" })).json().valid, false);
});

test("human oversight of service-created jobs: project owner and org admin yes, strangers no; user-job rules unchanged", async () => {
  const svcJob = await prisma.operatorJob.findUnique({ where: { id: F.execId } });
  assert.equal(await canAccessOperatorJob(U.A, svcJob!, "operator"), true, "project owner");
  assert.equal(await canAccessOperatorJob(U.ADMIN, svcJob!, "operator"), true, "org admin");
  assert.equal(await canAccessOperatorJob(U.B, svcJob!, "operator"), false);
  assert.equal(await canAccessOperatorJob(U.STRANGER, svcJob!, "qe"), false);
  const userJob = await prisma.operatorJob.findUnique({ where: { id: F.wA.job } });
  assert.equal(await canAccessOperatorJob(U.A, userJob!, "operator"), true);
  assert.equal(await canAccessOperatorJob(U.ADMIN, userJob!, "operator"), false, "org admins gain nothing over human-created jobs");
});

test("compatibility + contract: older version header accepted, OpenAPI documents exactly the registered routes", async () => {
  const r = await call(F.pA.token, "GET", "/projects", undefined, { "testmind-api-version": "2026-01-01" });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers["testmind-api-version"], "2026-12-01");
  const spec = JSON.parse(fs.readFileSync(path.resolve("openapi/v1.json"), "utf8"));
  const documented = Object.entries(spec.paths).flatMap(([p, ops]: any) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)).sort();
  const registered = [...new Set(routes.map(([m, u]) => `${m} ${u.replace(/:(\w+)/g, "{$1}")}`))].sort();
  assert.deepEqual(registered, documented);
  for (const [p, ops] of Object.entries(spec.paths) as any) for (const op of Object.values(ops) as any[]) assert.ok(SCOPES.includes(op["x-scope"]), `${p} declares a valid scope`);
});

test("redaction: key secrets, hashes and license tokens never appear in responses or audit metadata", async () => {
  const bodies = [await call(F.pA.token, "GET", "/projects"), await call(F.pA.token, "GET", `/executions/${F.wA.job}`), await call(F.pA.token, "GET", "/entitlements")].map((r) => r.body).join("\n");
  const key = await prisma.apiKey.findUnique({ where: { id: F.pA.keyId } });
  assert.ok(!bodies.includes(F.pA.token.split("_")[2]) && !bodies.includes(key!.secretHash));
  const audit = JSON.stringify(await prisma.orgAuditEvent.findMany({ where: { orgId: F.orgA } }));
  assert.ok(!audit.includes(F.pA.token.split("_")[2]) && !audit.includes(key!.secretHash) && !/tmlic1\.[A-Za-z0-9_-]{20,}/.test(audit));
});
