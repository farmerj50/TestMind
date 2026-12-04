// /v1 hardening: (1) outbound policy at admission, (2) lifecycle vs test outcome, (3) authorized,
// allowlisted, redacted and bounded run-artifact downloads - through the HTTP API and both SDKs.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

const REPORTS = fs.mkdtempSync(path.join(os.tmpdir(), "tm-v1-hard-"));
process.env.TM_REPORT_ROOT = REPORTS;
process.env.TM_API_KEY_PEPPER ??= "test-pepper-0123456789abcdef";
const { prisma } = await import("../../prisma.js");
const { default: publicApiV1 } = await import("./plugin.js");
const { memoryRateLimiter } = await import("./http.js");
const { deriveOutcome } = await import("./services.js");
const { artifactIdFor, ARTIFACT_LIMITS } = await import("./artifacts.js");
const { encryptSecret } = await import("../../lib/crypto.js");
const { generateDevKeyPair } = await import("../../lib/licensing/token.js");
const { issueLicense, createServicePrincipal, grantProject, issueApiKey } = await import("../../lib/licensing/admin.js");
const sdkUrl = new URL("../../../../../packages/sdk/src/index.ts", import.meta.url).href;

const PID = process.pid;
const OWNER = `hard-owner-${PID}`;
const SECRET = `s3cr3t-value-${PID}-do-not-leak`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const F: Record<string, any> = {};
let app: FastifyInstance, base = "";
const actor = { type: "system" as const, id: "test" };
const savedEnv = { NODE_ENV: process.env.NODE_ENV, TM_OUTBOUND_DEV_FIXTURES: process.env.TM_OUTBOUND_DEV_FIXTURES };

async function runWithResults(projectId: string, statuses: string[], status: "failed" | "succeeded", error: string | null = null) {
  const run = await prisma.testRun.create({ data: { projectId, status, error, startedAt: new Date(), finishedAt: new Date() } });
  for (const [i, s] of statuses.entries()) {
    const tc = await prisma.testCase.create({ data: { projectId, title: `case ${i}`, key: `hard-${run.id}-${i}` } });
    await prisma.testResult.create({ data: { runId: run.id, testCaseId: tc.id, status: s as any, durationMs: 10, message: s === "failed" ? "expected 1 got 2" : null } });
  }
  return run.id;
}
async function job(projectId: string, status: string, runId: string | null, error: string | null = null) {
  const j = await prisma.operatorJob.create({ data: { projectId, type: "qa", status: status as any, error, requestedBy: null, actorType: "service", actorId: "x", startedAt: new Date(), finishedAt: ["queued", "running"].includes(status) ? null : new Date(), contextJson: {} } });
  if (runId) await prisma.operatorTask.create({ data: { jobId: j.id, type: "execute", status: "succeeded", testRunId: runId } });
  return j.id;
}
const write = (rel: string, data: Buffer | string) => { const f = path.join(REPORTS, "runner-logs", rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };

before(async () => {
  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  const keys = generateDevKeyPair();
  const org = async (n: string) => {
    const o = await prisma.organization.create({ data: { name: n, slug: `hard-${n}-${PID}`, ownerId: OWNER } });
    await issueLicense({ orgId: o.id, edition: "team", expiresAt: new Date(Date.now() + 30 * 86_400_000), signingKeyPem: keys.privateKeyPem, kid: "k1", actor });
    return o.id;
  };
  F.org = await org("a"); F.other = await org("b");
  F.P = (await prisma.project.create({ data: { name: "P", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: F.org } })).id;
  F.Pinternal = (await prisma.project.create({ data: { name: "Internal", repoUrl: "http://10.0.0.5:8080", ownerId: OWNER, orgId: F.org } })).id;
  F.Pother = (await prisma.project.create({ data: { name: "O", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: F.other } })).id;
  await prisma.projectSecret.create({ data: { projectId: F.P, name: "login", key: "E2E_PASS", value: encryptSecret(SECRET) } });
  const key = async (orgId: string, scopes: string[], grants: Array<[string, string]>) => {
    const sp = await createServicePrincipal({ orgId, name: "ci", scopes, actor });
    for (const [p, perm] of grants) await grantProject({ principalId: sp.id, projectId: p, permissions: [perm], actor });
    return (await issueApiKey({ principalId: sp.id, orgId, actor })).token;
  };
  const all = ["projects:read", "executions:read", "executions:write", "qe:write", "artifacts:read"];
  F.key = await key(F.org, all, [[F.P, "execute"], [F.Pinternal, "execute"]]);
  F.noArtifacts = await key(F.org, ["executions:read"], [[F.P, "read"]]);
  F.otherKey = await key(F.other, all, [[F.Pother, "execute"]]);

  // Executions with REAL persisted rows (unit level; the real-worker E2E produces them for real).
  F.run1 = await runWithResults(F.P, ["passed", "passed", "passed", "failed"], "failed");
  F.jobCompletedFailing = await job(F.P, "succeeded", F.run1);
  F.run2 = await runWithResults(F.P, [], "failed", "Outbound policy rejected the test target: Host '127.0.0.1' resolves to a loopback address");
  F.jobInfra = await job(F.P, "failed", F.run2, "Test run failed");
  F.jobRunning = await job(F.P, "running", null);
  F.runOther = await runWithResults(F.P, ["passed"], "succeeded");
  await job(F.P, "succeeded", F.runOther);

  write(`${F.run1}/stdout.txt`, `[worker] login with password=${SECRET} ok\n`);
  write(`${F.run1}/stderr.txt`, Buffer.alloc(ARTIFACT_LIMITS.log + 1, 0x61));
  write(`${F.run1}/report.json`, "{}");
  write(`${F.run1}/.auth/state.json`, `{"cookies":"${SECRET}"}`);
  write(`${F.run1}/test-results/project-0/fixture-shop-fixture-shop--cd8f5-rate-product-style-failure--generated-and-a-very-long-title/test-failed-1.png`, PNG);
  write(`${F.run1}/test-results/project-0/case-3/trace.zip`, "PK-not-a-valid-trace");
  write(`${F.run1}/test-results/project-0/case-3/error-context.md`, SECRET);
  write(`${F.runOther}/test-results/project-0/x/test-failed-1.png`, PNG);

  app = Fastify();
  await app.register(publicApiV1, { prefix: "/v1", rateLimiter: memoryRateLimiter(), publisher: null, cancelDeps: { setCancelKey: async () => {}, removeQueuedRun: async () => {}, removeQueuedJob: async () => {} } } as any);
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as any).port}/v1`;
});

after(async () => {
  await app?.close();
  for (const [k, v] of Object.entries(savedEnv)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  const projects = [F.P, F.Pinternal, F.Pother];
  const orgs = [F.org, F.other];
  const sps = (await prisma.servicePrincipal.findMany({ where: { orgId: { in: orgs } }, select: { id: true } })).map((p) => p.id);
  await prisma.idempotencyRecord.deleteMany({ where: { principalId: { in: sps } } });
  await prisma.usageReservation.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.usageCounter.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.operatorTask.deleteMany({ where: { job: { projectId: { in: projects } } } });
  await prisma.operatorJob.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.testResult.deleteMany({ where: { run: { projectId: { in: projects } } } });
  await prisma.testRun.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.testCase.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.projectSecret.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
  fs.rmSync(REPORTS, { recursive: true, force: true });
});

const call = (key: string, method: string, url: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method: method as any, url: `/v1${url}`, headers: { authorization: `Bearer ${key}`, ...(body ? { "idempotency-key": `k-${Math.random()}` } : {}), ...extra }, ...(body ? { payload: body as any } : {}) });

// ── 1. Outbound policy at admission ───────────────────────────────────────────
test("admission: loopback, metadata (incl. IPv4-mapped IPv6), http and private configured targets are refused", async () => {
  for (const baseUrl of ["http://127.0.0.1:9999", "https://127.0.0.1/", "https://[::ffff:a9fe:a9fe]/latest/meta-data", "https://localhost/", "http://shop.example.com/"]) {
    const r = await call(F.key, "POST", `/projects/${F.P}/executions`, { baseUrl });
    assert.equal(r.statusCode, 400, `${baseUrl}: ${r.body}`);
    assert.equal(r.json().error.code, "invalid_base_url");
  }
  // No explicit baseUrl: the project's configured target (http + private) is what the worker would drive.
  const internal = await call(F.key, "POST", `/projects/${F.Pinternal}/executions`, {});
  assert.equal(internal.statusCode, 400, internal.body);
  assert.match(internal.json().error.message, /configured target URL/);
  const qe = await call(F.key, "POST", `/projects/${F.P}/qe-runs`, { inputKind: "app_url", input: "https://169.254.169.254/" });
  assert.ok([400, 409].includes(qe.statusCode), qe.body); // 409 only if autonomous QA is disabled on this server
  if (qe.statusCode === 400) assert.equal(qe.json().error.code, "invalid_base_url");
  // Unresolvable configured target is deferred to the worker/egress proxy (nothing is reachable).
  assert.equal((await call(F.key, "POST", `/projects/${F.P}/executions`, {})).statusCode, 202);
});

test("admission: an approved dev fixture is accepted only outside production", async () => {
  process.env.TM_OUTBOUND_DEV_FIXTURES = "http://127.0.0.1:47811";
  process.env.NODE_ENV = "development";
  assert.equal((await call(F.key, "POST", `/projects/${F.P}/executions`, { baseUrl: "http://127.0.0.1:47811/" })).statusCode, 202);
  assert.equal((await call(F.key, "POST", `/projects/${F.P}/executions`, { baseUrl: "http://127.0.0.1:47812/" })).statusCode, 400, "only the exact approved origin");
  process.env.NODE_ENV = "production";
  assert.equal((await call(F.key, "POST", `/projects/${F.P}/executions`, { baseUrl: "http://127.0.0.1:47811/" })).statusCode, 400);
  process.env.NODE_ENV = savedEnv.NODE_ENV ?? "test";
});

// ── 2. Lifecycle vs test outcome ─────────────────────────────────────────────
test("a completed execution with failing tests reports lifecycle=completed and outcome=failed with real counts", async () => {
  const e = (await call(F.key, "GET", `/executions/${F.jobCompletedFailing}`)).json().execution;
  assert.equal(e.status, "succeeded", "raw status kept for compatibility");
  assert.equal(e.lifecycle, "completed");
  assert.deepEqual(e.outcome, { result: "failed", total: 4, passed: 3, failed: 1, skipped: 0, errors: 0, complete: true, infrastructureError: null });
  const r = (await call(F.key, "GET", `/executions/${F.jobCompletedFailing}/results`)).json();
  assert.equal(r.execution.outcome.result, "failed");
  assert.equal(r.results.length, 4);
});

test("an infrastructure failure is reported as outcome=error with the cause, never as failing tests", async () => {
  const e = (await call(F.key, "GET", `/executions/${F.jobInfra}`)).json().execution;
  assert.equal(e.lifecycle, "failed");
  assert.equal(e.outcome.result, "error");
  assert.equal(e.outcome.total, 0);
  assert.equal(e.outcome.failed, 0);
  assert.ok(e.outcome.infrastructureError);
  const running = (await call(F.key, "GET", `/executions/${F.jobRunning}`)).json().execution;
  assert.equal(running.lifecycle, "running");
  assert.equal(running.outcome.result, "pending");
});

test("re-run attempts (QE repair verification) count once: each test's final result, with attempts", async () => {
  const tc = await prisma.testCase.create({ data: { projectId: F.P, title: "checkout total", key: `hard-rerun-${PID}` } });
  const tc2 = await prisma.testCase.create({ data: { projectId: F.P, title: "header", key: `hard-rerun2-${PID}` } });
  const first = await prisma.testRun.create({ data: { projectId: F.P, status: "failed", startedAt: new Date(), finishedAt: new Date(), createdAt: new Date(Date.now() - 60_000) } });
  await prisma.testResult.create({ data: { runId: first.id, testCaseId: tc.id, status: "failed", message: "boom" } });
  await prisma.testResult.create({ data: { runId: first.id, testCaseId: tc2.id, status: "passed" } });
  const verify = await prisma.testRun.create({ data: { projectId: F.P, status: "succeeded", startedAt: new Date(), finishedAt: new Date() } });
  await prisma.testResult.create({ data: { runId: verify.id, testCaseId: tc.id, status: "passed" } });
  const j = await prisma.operatorJob.create({ data: { projectId: F.P, type: "qa", status: "succeeded", requestedBy: null, actorType: "service", actorId: "x", startedAt: new Date(), finishedAt: new Date(), contextJson: {} } });
  for (const r of [first.id, verify.id]) await prisma.operatorTask.create({ data: { jobId: j.id, type: "execute", status: "succeeded", testRunId: r } });
  const res = (await call(F.key, "GET", `/executions/${j.id}/results`)).json();
  assert.equal(res.results.length, 2, "one row per test, not per attempt");
  const fixed = res.results.find((r: any) => r.testCaseId === tc.id);
  assert.deepEqual([fixed.status, fixed.attempts, fixed.runId], ["passed", 2, verify.id]);
  assert.deepEqual([res.execution.outcome.result, res.execution.outcome.total, res.execution.outcome.failed], ["passed", 2, 0]);
  assert.match((await call(F.key, "GET", `/executions/${j.id}/results?format=junit`)).body, /tests="2" failures="0"/);
});

test("outcome derivation covers every lifecycle/result combination", async () => {
  const c = (passed: number, failed = 0, skipped = 0, errors = 0) => ({ passed, failed, skipped, errors });
  const ok = [{ id: "r", status: "succeeded", error: null, resultCount: 2 }];
  assert.equal(deriveOutcome({ status: "partial", error: null }, ok, c(2)).result, "passed");
  assert.equal(deriveOutcome({ status: "succeeded", error: null }, [], c(0)).result, "no_tests");
  assert.equal(deriveOutcome({ status: "succeeded", error: null }, ok, c(0, 0, 2)).result, "no_tests");
  assert.equal(deriveOutcome({ status: "canceled", error: null }, [], c(0)).result, "not_run");
  assert.equal(deriveOutcome({ status: "succeeded", error: null }, ok, c(1, 0, 0, 1)).result, "failed", "test-level errors are test failures");
  const crashedAfter = deriveOutcome({ status: "failed", error: "worker lost" }, ok, c(2));
  assert.deepEqual([crashedAfter.result, crashedAfter.complete, crashedAfter.infrastructureError], ["passed", false, "worker lost"], "results kept, incompleteness flagged");
  // A QE run that FINISHED blocked (needs human action) is terminal and not an infrastructure error;
  // a job waiting on an approval (no finishedAt) is still live.
  const halted = deriveOutcome({ status: "blocked", error: "Automatic repair is disabled", finishedAt: new Date() }, [], c(0));
  assert.deepEqual([halted.result, halted.infrastructureError], ["not_run", null]);
  assert.equal(deriveOutcome({ status: "blocked", error: null, finishedAt: null }, [], c(0)).result, "pending");
  const { lifecycleOf } = await import("./services.js");
  assert.equal(lifecycleOf("blocked", new Date()), "blocked");
  assert.equal(lifecycleOf("blocked", null), "waiting");
  const mixed = deriveOutcome({ status: "succeeded", error: null }, [...ok, { id: "b", status: "failed", error: "browser crashed", resultCount: 0 }], c(2));
  assert.deepEqual([mixed.result, mixed.complete, mixed.infrastructureError], ["passed", false, "browser crashed"]);
});

// ── 3. Artifacts ──────────────────────────────────────────────────────────────
test("artifact listing is allowlisted: screenshots, traces, logs only; hidden, report and markdown files are invisible", async () => {
  const r = await call(F.key, "GET", `/executions/${F.jobCompletedFailing}/artifacts`);
  assert.equal(r.statusCode, 200, r.body);
  const list = r.json();
  const names = list.artifacts.map((a: any) => `${a.kind}:${a.name}`).sort();
  assert.deepEqual(names, ["log:stderr.txt", "log:stdout.txt", "screenshot:test-results/project-0/fixture-shop-fixture-shop--cd8f5-rate-product-style-failure--generated-and-a-very-long-title/test-failed-1.png", "trace:test-results/project-0/case-3/trace.zip"]);
  assert.equal(list.artifacts.find((a: any) => a.name === "stderr.txt").downloadable, false, "over the log limit");
  assert.ok(!r.body.includes(SECRET) && !r.body.includes(REPORTS), "no secrets or storage paths in the listing");
  F.artifacts = Object.fromEntries(list.artifacts.map((a: any) => [a.name, a.id]));
});

test("artifact download: bytes, redaction, sanitized-or-blocked traces, size bound, audit", async () => {
  const shot = await call(F.key, "GET", `/executions/${F.jobCompletedFailing}/artifacts/${F.artifacts["test-results/project-0/fixture-shop-fixture-shop--cd8f5-rate-product-style-failure--generated-and-a-very-long-title/test-failed-1.png"]}`);
  assert.equal(shot.statusCode, 200);
  assert.equal(shot.headers["content-type"], "image/png");
  assert.equal(shot.headers["x-content-type-options"], "nosniff");
  assert.match(String(shot.headers["content-disposition"]), /^attachment; filename="test-failed-1.png"$/);
  assert.ok(shot.rawPayload.equals(PNG));
  const log = await call(F.key, "GET", `/executions/${F.jobCompletedFailing}/artifacts/${F.artifacts["stdout.txt"]}`);
  assert.equal(log.statusCode, 200);
  assert.ok(!log.body.includes(SECRET), "project secret redacted from logs");
  assert.match(log.body, /login with/);
  assert.equal(log.headers["x-testmind-artifact-policy"], "redacted");
  const trace = await call(F.key, "GET", `/executions/${F.jobCompletedFailing}/artifacts/${F.artifacts["test-results/project-0/case-3/trace.zip"]}`);
  assert.equal(trace.statusCode, 422, "an unsanitizable trace is never released raw");
  assert.equal(trace.json().error.code, "artifact_blocked");
  assert.equal((await call(F.key, "GET", `/executions/${F.jobCompletedFailing}/artifacts/${F.artifacts["stderr.txt"]}`)).statusCode, 413);
  const audit = await prisma.orgAuditEvent.findMany({ where: { orgId: F.org, action: "api.artifact.download" } });
  assert.ok(audit.length >= 2 && audit.every((a) => !JSON.stringify(a.metadataJson).includes(SECRET)));
});

test("artifact authorization: forged, traversal, hidden and cross-execution ids are 404; missing scope 403; other org 404", async () => {
  const get = (key: string, exec: string, id: string) => call(key, "GET", `/executions/${exec}/artifacts/${id}`);
  for (const id of [artifactIdFor(F.runOther, "test-results/project-0/x/test-failed-1.png"), artifactIdFor(F.run1, "../../../etc/hosts"), artifactIdFor(F.run1, ".auth/state.json"), artifactIdFor(F.run1, "report.json"), artifactIdFor(F.run1, "test-results/project-0/case-3/error-context.md"), "not-base64!!", "AAAA"]) {
    assert.equal((await get(F.key, F.jobCompletedFailing, id)).statusCode, 404, id);
  }
  const noScope = await get(F.noArtifacts, F.jobCompletedFailing, F.artifacts["stdout.txt"]);
  assert.equal(noScope.statusCode, 403);
  assert.equal(noScope.json().error.code, "insufficient_scope");
  assert.equal((await call(F.otherKey, "GET", `/executions/${F.jobCompletedFailing}/artifacts`)).statusCode, 404);
  assert.equal((await get(F.otherKey, F.jobCompletedFailing, F.artifacts["stdout.txt"])).statusCode, 404);
});

test("SDKs: TypeScript and Python list + download with a client-side byte cap; CLI-facing types carry the outcome", async () => {
  const { TestMindClient } = (await import(sdkUrl)) as any;
  const c = new TestMindClient({ apiKey: F.key, baseUrl: base });
  const exec = await c.executions.get(F.jobCompletedFailing);
  assert.equal(exec.outcome.result, "failed");
  const list = await c.executions.artifacts(F.jobCompletedFailing);
  const shot = list.artifacts.find((a: any) => a.kind === "screenshot");
  const d = await c.executions.downloadArtifact(F.jobCompletedFailing, shot.id);
  assert.ok(Buffer.from(d.data).equals(PNG));
  await assert.rejects(c.executions.downloadArtifact(F.jobCompletedFailing, shot.id, { maxBytes: 10 }), (e: any) => e.code === "artifact_too_large");

  const program = `
import sys, testmind
c = testmind.TestMindClient()
lst = c.list_artifacts(sys.argv[1])
shot = [a for a in lst["artifacts"] if a["kind"] == "screenshot"][0]
d = c.download_artifact(sys.argv[1], shot["id"])
try:
    c.download_artifact(sys.argv[1], shot["id"], max_bytes=10); capped = False
except testmind.TestMindError as e:
    capped = e.code == "artifact_too_large"
print(len(d["data"]), d["content_type"], capped, c.get_execution(sys.argv[1])["outcome"]["result"])
`;
  const out = await new Promise<string>((resolve) => {
    const p = spawn("python", ["-I", "-c", `import sys; sys.path.insert(0, r"${path.resolve("..", "..", "sdks", "python")}")\n${program}`, F.jobCompletedFailing], { env: { ...process.env, TESTMIND_API_KEY: F.key, TESTMIND_API_URL: base } });
    let s = ""; p.stdout.on("data", (x) => (s += x)); p.stderr.on("data", (x) => (s += x)); p.on("close", () => resolve(s.trim()));
  });
  assert.equal(out, `${PNG.length} image/png True failed`);
});
