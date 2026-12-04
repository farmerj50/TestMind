// FINAL ACCEPTANCE: a third-party system, with no TestMind UI, authenticates through the public API,
// starts an authorized QE execution, retrieves results and enforces a quality gate.
//
// Real: HTTP server (/v1 on a real port), database, licensing/admission, idempotency, the `testmind`
// CLI and a Python program using the Python SDK - each in its OWN OS process, talking HTTP.
// Simulated: the execution engine. When a job is published, this test acts as the worker and writes
// the run + results (the engine itself is covered by runner/autonomous-qe.integration.test.ts).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

process.env.TM_API_KEY_PEPPER ??= "test-pepper-0123456789abcdef";
const { prisma } = await import("../../prisma.js");
const { default: publicApiV1 } = await import("./plugin.js");
const { memoryRateLimiter } = await import("./http.js");
const { generateDevKeyPair } = await import("../../lib/licensing/token.js");
const { issueLicense, createServicePrincipal, grantProject, issueApiKey } = await import("../../lib/licensing/admin.js");

const PID = process.pid;
const OWNER = `acc-owner-${PID}`;
const REPO = path.resolve("..", "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tm-accept-"));
const F: Record<string, any> = {};
let app: FastifyInstance, base = "";

/** Plays the worker: when a job is published, run it and record results (3 passed, 1 failed). */
const pendingWork: Promise<unknown>[] = [];
async function simulateWorker(spec: any) {
  const jobId = spec.data.operatorJobId as string;
  const job = await prisma.operatorJob.update({ where: { id: jobId }, data: { status: "running", startedAt: new Date() } });
  pendingWork.push(new Promise((r) => setTimeout(r, 300)).then(async () => {
    const run = await prisma.testRun.create({ data: { projectId: job.projectId, status: "failed", startedAt: new Date(), finishedAt: new Date(), summary: JSON.stringify({ passed: 3, failed: 1 }) } });
    await prisma.operatorTask.create({ data: { jobId, type: "execute", status: "failed", testRunId: run.id, startedAt: new Date(), finishedAt: new Date() } });
    for (const [i, status] of (["passed", "passed", "passed", "failed"] as const).entries()) {
      const tc = await prisma.testCase.create({ data: { projectId: job.projectId, title: `checkout scenario ${i} [qe:s${i}]`, key: `acc-${jobId}-${i}` } });
      await prisma.testResult.create({ data: { runId: run.id, testCaseId: tc.id, status, durationMs: 100 + i, message: status === "failed" ? "expect(total).toHaveText('$42.00')\nReceived: '$0.00'" : null } });
    }
    await prisma.operatorJob.update({ where: { id: jobId }, data: { status: "partial", finishedAt: new Date(), error: "Verified 3/4 planned scenarios" } });
  }));
}

before(async () => {
  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  const keys = generateDevKeyPair();
  const org = async (n: string) => (await prisma.organization.create({ data: { name: n, slug: `acc-${n}-${PID}`, ownerId: OWNER } })).id;
  F.org = await org("customer"); F.other = await org("other");
  for (const o of [F.org, F.other]) await issueLicense({ orgId: o, edition: "team", expiresAt: new Date(Date.now() + 30 * 86_400_000), signingKeyPem: keys.privateKeyPem, kid: "k1", actor: { type: "system", id: "test" } });
  F.project = (await prisma.project.create({ data: { name: "Shop", repoUrl: "https://example.com", ownerId: OWNER, orgId: F.org } })).id;
  F.otherProject = (await prisma.project.create({ data: { name: "Other", repoUrl: "https://example.com", ownerId: OWNER, orgId: F.other } })).id;
  const sp = await createServicePrincipal({ orgId: F.org, name: "ci-pipeline", scopes: ["projects:read", "qe:write", "qe:read", "executions:write", "executions:read"], actor: { type: "user", id: OWNER } });
  await grantProject({ principalId: sp.id, projectId: F.project, permissions: ["execute"], actor: { type: "user", id: OWNER } });
  F.key = (await issueApiKey({ principalId: sp.id, orgId: F.org, actor: { type: "user", id: OWNER } })).token;
  const spOther = await createServicePrincipal({ orgId: F.other, name: "intruder", scopes: ["qe:write", "executions:read"], actor: { type: "user", id: OWNER } });
  F.otherKey = (await issueApiKey({ principalId: spOther.id, orgId: F.other, actor: { type: "user", id: OWNER } })).token;

  app = Fastify();
  await app.register(publicApiV1, { prefix: "/v1", rateLimiter: memoryRateLimiter(), publisher: { publish: async (s: any) => { void simulateWorker(s); }, exists: async () => true }, cancelDeps: { setCancelKey: async () => {}, removeQueuedRun: async () => {}, removeQueuedJob: async () => {} } } as any);
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as any).port}/v1`;
});

after(async () => {
  await app?.close();
  await Promise.allSettled(pendingWork);
  const projects = [F.project, F.otherProject];
  await prisma.idempotencyRecord.deleteMany({ where: { principalId: { in: (await prisma.servicePrincipal.findMany({ where: { orgId: { in: [F.org, F.other] } }, select: { id: true } })).map((p) => p.id) } } });
  await prisma.usageReservation.deleteMany({ where: { orgId: { in: [F.org, F.other] } } });
  await prisma.usageCounter.deleteMany({ where: { orgId: { in: [F.org, F.other] } } });
  await prisma.operatorTask.deleteMany({ where: { job: { projectId: { in: projects } } } });
  await prisma.operatorJob.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.testResult.deleteMany({ where: { run: { projectId: { in: projects } } } });
  await prisma.testRun.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.testCase.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: { in: [F.org, F.other] } } });
  await prisma.organization.deleteMany({ where: { id: { in: [F.org, F.other] } } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function proc(cmd: string, args: string[], env: Record<string, string>, cwd = REPO): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}
const cli = (args: string[], key: string) => proc(process.execPath, ["--import", "tsx", "packages/sdk/src/cli.ts", ...args], { TESTMIND_API_KEY: key, TESTMIND_API_URL: base, GITHUB_RUN_ID: "", CI_JOB_ID: "", BUILD_TAG: "", BUILD_BUILDID: "" });

test("CLI (separate process): authenticate -> start authorized QE execution -> results -> quality gate passes (exit 0)", async () => {
  const junit = path.join(TMP, "junit.xml"), json = path.join(TMP, "results.json");
  const r = await cli(["run", "--project", F.project, "--qe", "https://example.com", "--gate", "passRate>=70,total>=4", "--junit", junit, "--json", json, "--poll", "200ms", "--timeout", "60s"], F.key);
  assert.equal(r.code, 0, `stdout:\n${r.out}\nstderr:\n${r.err}`);
  assert.match(r.out, /Started autonomous_qe /);
  assert.match(r.out, /Tests: 4 total, 3 passed, 1 failed/);
  assert.match(r.out, /Quality gate: PASSED/);
  const report = JSON.parse(fs.readFileSync(json, "utf8"));
  assert.equal(report.execution.kind, "autonomous_qe");
  assert.equal(report.execution.status, "partial");
  assert.equal(report.gate.metrics.passRate, 75);
  assert.match(fs.readFileSync(junit, "utf8"), /<testsuites name="testmind" tests="4" failures="1"/);
  assert.ok(!(r.out + r.err).includes(F.key), "key never printed");
  F.execId = report.execution.id;
  const job = await prisma.operatorJob.findUnique({ where: { id: F.execId } });
  assert.equal(job!.actorType, "service");
  assert.equal(job!.requestedBy, null, "no human identity was used");
});

test("CLI: a stricter gate on the same execution fails the build (exit 1)", async () => {
  const r = await cli(["results", F.execId, "--gate", "failed<=0"], F.key);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /FAIL  failed<=0  \(actual 1\)/);
});

test("CLI: another organization's key cannot start work on, or read, this project (exit 3)", async () => {
  assert.equal((await cli(["run", "--project", F.project, "--qe", "https://example.com", "--timeout", "10s"], F.otherKey)).code, 3);
  assert.equal((await cli(["results", F.execId], F.otherKey)).code, 3);
  assert.equal((await cli(["run", "--project", F.project, "--qe", "https://example.com"], "tm_0000000000000000_" + "x".repeat(48))).code, 3, "invalid key");
});

test("Python program using the Python SDK (separate process): same flow, gate enforced", async () => {
  const program = `
import sys, testmind
c = testmind.TestMindClient()
run = c.start_qe_run(sys.argv[1], "https://example.com", idempotency_key="py-acceptance-${PID}")
res = c.wait_for_results(run["id"], timeout=60, interval=0.2)
report = testmind.evaluate_gates(res, testmind.parse_gates("passRate>=70,total>=4"))
print(run["id"], report["metrics"]["passRate"], report["passed"])
sys.exit(0 if report["passed"] else 1)
`;
  const r = await proc("python", ["-I", "-c", `import sys; sys.path.insert(0, r"${path.join(REPO, "sdks", "python")}")\n${program}`, F.project], { TESTMIND_API_KEY: F.key, TESTMIND_API_URL: base });
  assert.equal(r.code, 0, r.out + r.err);
  const [id, passRate, passed] = r.out.trim().split(/\s+/);
  assert.equal(passRate, "75.0");
  assert.equal(passed, "True");
  assert.notEqual(id, F.execId, "a distinct, independently started execution");
});
