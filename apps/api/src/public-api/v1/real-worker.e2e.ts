// REAL-WORKER end-to-end acceptance (opt-in; not part of the regression suite).
//
//   TM_E2E_REAL_WORKER=1 node --import tsx --test --test-force-exit src/public-api/v1/real-worker.e2e.ts
//
// Requires the existing local stack: PostgreSQL, Redis and a running API process with
// START_WORKERS=1 (it owns the operator-jobs and test-runs BullMQ workers) whose environment
// approves the fixture as a development-only outbound exception:
//   TM_OUTBOUND_DEV_FIXTURES=http://127.0.0.1:47811   (NODE_ENV != production; see lib/outbound-policy.ts)
// This test:
//   - serves /v1 from its own process with the REAL queue publisher (no fake publisher)
//   - serves a controlled fixture web app on the approved 127.0.0.1 port, plus a FORBIDDEN local
//     service the fixture page tries to reach (must be stopped by the worker's egress proxy)
//   - creates a curated suite of real Playwright specs (3 pass, 1 fails on a value assertion)
//   - drives everything from the `testmind` CLI in a SEPARATE OS process
// It never writes test results and never touches BullMQ directly: work reaches the worker only
// through /v1 -> admission/outbox -> Redis, and every result comes from Playwright.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import IORedis from "ioredis";

const ENABLED = process.env.TM_E2E_REAL_WORKER === "1";
process.env.TM_API_KEY_PEPPER ??= "e2e-pepper-0123456789abcdef";
const FIXTURE_PORT = Number(process.env.TM_E2E_FIXTURE_PORT ?? 47811);
// Same approved exception in this process (its /v1 admission applies the same policy as the worker).
process.env.TM_OUTBOUND_DEV_FIXTURES ??= `http://127.0.0.1:${FIXTURE_PORT}`;
const PID = process.pid;
const REPO = path.resolve("..", "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tm-e2e-"));
const F: Record<string, any> = {};
let api: FastifyInstance | undefined, fixture: http.Server | undefined, forbidden: http.Server | undefined, base = "";
const forbiddenHits: string[] = [];
let prisma: any;
const log = (...a: unknown[]) => console.log("[e2e]", ...a);

const SPEC = `import { test, expect } from '@playwright/test';

test.describe('fixture shop', () => {
  test('checkout page renders its heading', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible();
  });
  test('order total is shown', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('total')).toHaveText('$42.00');
  });
  test('payment form has an email field', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('input[type=email]')).toHaveCount(1);
  });
  test('page title advertises the sale (deliberate product-style failure)', async ({ page }) => {
    await page.goto('/');
    expect(await page.title()).toBe('Shop - Sale');
  });
});
`;

async function workersOnline() {
  const r = new IORedis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
  try {
    const list = String(await r.call("CLIENT", "LIST"));
    const count = (q: string) => list.split("\n").filter((l) => l.includes(`name=bull:${Buffer.from(q).toString("base64").replace(/=+$/, "")}`) && /cmd=bzpopmin/.test(l)).length;
    return { operator: count("operator-jobs"), runs: count("test-runs") };
  } finally { await r.quit(); }
}

before(async () => {
  if (!ENABLED) return;
  ({ prisma } = await import("../../prisma.js"));
  const { CURATED_ROOT } = await import("../../lib/storageRoots.js");
  const { generateDevKeyPair } = await import("../../lib/licensing/token.js");
  const { issueLicense, createServicePrincipal, grantProject, issueApiKey } = await import("../../lib/licensing/admin.js");
  const { default: publicApiV1 } = await import("./plugin.js");
  const { memoryRateLimiter } = await import("./http.js");

  F.workers = await workersOnline();
  log("BullMQ workers online:", F.workers);

  // Stand-in for an internal service (Redis, the API, cloud metadata) on the same loopback interface.
  forbidden = http.createServer((req, res) => { forbiddenHits.push(String(req.url)); res.end("internal"); });
  forbidden.on("connection", () => forbiddenHits.push("<tcp>"));
  await new Promise<void>((r) => forbidden!.listen(0, "127.0.0.1", r));
  F.forbiddenHostPort = `127.0.0.1:${(forbidden.address() as any).port}`;
  fixture = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><head><title>Shop</title></head><body><main><h1>Checkout</h1><p>Total: <span data-testid="total">$42.00</span></p><form><label>Email <input type="email" name="email"></label><button type="submit">Pay</button></form><img alt="" src="http://${F.forbiddenHostPort}/pixel.png"><script>fetch("http://${F.forbiddenHostPort}/api").catch(() => {});</script></main></body></html>`);
  });
  await new Promise<void>((r, j) => { fixture!.once("error", j); fixture!.listen(FIXTURE_PORT, "127.0.0.1", r); });
  F.fixtureUrl = `http://127.0.0.1:${FIXTURE_PORT}`;

  const OWNER = `e2e-owner-${PID}`;
  F.owner = OWNER;
  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  F.org = (await prisma.organization.create({ data: { name: "E2E customer", slug: `e2e-${PID}`, ownerId: OWNER } })).id;
  const keys = generateDevKeyPair();
  await issueLicense({ orgId: F.org, edition: "team", expiresAt: new Date(Date.now() + 86_400_000), signingKeyPem: keys.privateKeyPem, kid: "e2e", actor: { type: "system", id: "e2e" } });
  // The project's application URL is the fixture (a non-git URL -> the worker's base URL).
  F.project = (await prisma.project.create({ data: { name: "E2E fixture shop", repoUrl: F.fixtureUrl, ownerId: OWNER, orgId: F.org } })).id;
  F.rootRel = `e2e-real-worker-${PID}`;
  F.suiteDir = path.join(CURATED_ROOT, F.rootRel);
  fs.mkdirSync(F.suiteDir, { recursive: true });
  fs.writeFileSync(path.join(F.suiteDir, "fixture-shop.spec.ts"), SPEC);
  F.suite = (await prisma.curatedSuite.create({ data: { projectId: F.project, name: `e2e-${PID}`, rootRel: F.rootRel } })).id;
  // A second project whose configured target cannot be resolved: admission defers DNS to the worker,
  // which must refuse it under the same policy (worker-side enforcement, no browser ever starts).
  F.projectBlocked = (await prisma.project.create({ data: { name: "E2E unresolvable target", repoUrl: "https://tm-e2e-target.invalid", ownerId: OWNER, orgId: F.org } })).id;
  F.suiteBlocked = (await prisma.curatedSuite.create({ data: { projectId: F.projectBlocked, name: `e2e-${PID}`, rootRel: F.rootRel } })).id;
  const sp = await createServicePrincipal({ orgId: F.org, name: "e2e-ci", scopes: ["projects:read", "executions:write", "executions:read", "artifacts:read"], actor: { type: "user", id: OWNER } });
  await grantProject({ principalId: sp.id, projectId: F.project, permissions: ["execute"], actor: { type: "user", id: OWNER } });
  await grantProject({ principalId: sp.id, projectId: F.projectBlocked, permissions: ["execute"], actor: { type: "user", id: OWNER } });
  F.principal = sp.id;
  F.key = (await issueApiKey({ principalId: sp.id, orgId: F.org, actor: { type: "user", id: OWNER } })).token;

  api = Fastify();
  await api.register(publicApiV1, { prefix: "/v1", rateLimiter: memoryRateLimiter() } as any); // real queue publisher + real cancel deps
  await api.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(api.server.address() as any).port}/v1`;
  log("fixture app:", F.fixtureUrl, "| /v1:", base);
});

after(async () => {
  if (!ENABLED) return;
  await api?.close();
  await new Promise((r) => (fixture ? fixture.close(r) : r(null)));
  await new Promise((r) => (forbidden ? forbidden.close(r) : r(null)));
  const q = (fn: () => Promise<unknown>) => fn().catch((e) => log("cleanup:", String(e?.message ?? e).slice(0, 120)));
  const projects = [F.project, F.projectBlocked].filter(Boolean);
  const jobs = (await prisma.operatorJob.findMany({ where: { projectId: { in: projects } }, select: { id: true } })).map((j: any) => j.id);
  await q(() => prisma.humanInterventionCandidate.deleteMany({ where: { projectId: { in: projects } } }));
  await q(() => prisma.testHealingAttempt.deleteMany({ where: { run: { projectId: { in: projects } } } }));
  await q(() => prisma.operatorDecision.deleteMany({ where: { jobId: { in: jobs } } }));
  await q(() => prisma.operatorApproval.deleteMany({ where: { jobId: { in: jobs } } }));
  await q(() => prisma.operatorArtifact.deleteMany({ where: { jobId: { in: jobs } } }));
  await q(() => prisma.operatorTask.deleteMany({ where: { jobId: { in: jobs }, parentTaskId: { not: null } } }));
  await q(() => prisma.operatorTask.deleteMany({ where: { jobId: { in: jobs } } }));
  await q(() => prisma.operatorJob.deleteMany({ where: { id: { in: jobs } } }));
  await q(() => prisma.testResult.deleteMany({ where: { run: { projectId: { in: projects } } } }));
  await q(() => prisma.testRun.deleteMany({ where: { projectId: { in: projects } } }));
  await q(() => prisma.testCase.deleteMany({ where: { projectId: { in: projects } } }));
  await q(() => prisma.curatedSuite.deleteMany({ where: { projectId: { in: projects } } }));
  await q(() => prisma.idempotencyRecord.deleteMany({ where: { principalId: F.principal } }));
  await q(() => prisma.usageReservation.deleteMany({ where: { orgId: F.org } }));
  await q(() => prisma.usageCounter.deleteMany({ where: { orgId: F.org } }));
  await q(() => prisma.auditLog.deleteMany({ where: { projectId: { in: projects } } }));
  await q(() => prisma.project.deleteMany({ where: { id: { in: projects } } }));
  await q(() => prisma.orgAuditEvent.deleteMany({ where: { orgId: F.org } }));
  await q(() => prisma.organization.deleteMany({ where: { id: F.org } }));
  await q(() => prisma.user.deleteMany({ where: { id: F.owner } }));
  if (F.suiteDir) fs.rmSync(F.suiteDir, { recursive: true, force: true });
  fs.rmSync(TMP, { recursive: true, force: true });
  await prisma.$disconnect();
});

function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", "packages/sdk/src/cli.ts", ...args], {
      cwd: REPO, env: { ...process.env, TESTMIND_API_KEY: F.key, TESTMIND_API_URL: base, GITHUB_RUN_ID: "", CI_JOB_ID: "", BUILD_TAG: "", BUILD_BUILDID: "" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; process.stdout.write(`  [cli] ${d}`); });
    p.stderr.on("data", (d) => { err += d; process.stdout.write(`  [cli:err] ${d}`); });
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

test("real worker: CLI -> /v1 -> Redis/BullMQ -> operator + test-run workers -> Playwright -> results -> gate", { skip: !ENABLED && "set TM_E2E_REAL_WORKER=1 with the local API/worker running" }, async () => {
  assert.ok(F.workers.operator >= 1 && F.workers.runs >= 1, `a BullMQ worker must be consuming operator-jobs and test-runs (found ${JSON.stringify(F.workers)})`);
  const json = path.join(TMP, "results.json"), junit = path.join(TMP, "junit.xml"), evidenceDir = path.join(TMP, "evidence");

  // 1-2. Authenticate with the service-principal key and submit the execution through /v1.
  const started = Date.now();
  const run = await cli(["run", "--project", F.project, "--suite", F.suite, "--gate", "passRate>=75,total>=4", "--json", json, "--junit", junit, "--artifacts-dir", evidenceDir, "--poll", "2s", "--timeout", "10m"]);
  log(`CLI finished in ${Math.round((Date.now() - started) / 1000)}s with exit ${run.code}`);
  const report = JSON.parse(fs.readFileSync(json, "utf8"));
  const execId = report.execution.id;
  F.execId = execId;

  // 3. The real workers received and executed it (state written by the worker processes, not this test).
  const job = await prisma.operatorJob.findUnique({ where: { id: execId }, include: { tasks: true } });
  log("operator job:", { status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt, actorType: job.actorType, requestedBy: job.requestedBy, tasks: job.tasks.map((t: any) => `${t.type}:${t.status}`) });
  assert.equal(job.actorType, "service");
  assert.equal(job.requestedBy, null);
  assert.ok(job.startedAt, "the operator worker picked the job up");
  const execTask = job.tasks.find((t: any) => t.type === "execute" && t.testRunId);
  assert.ok(execTask, "the operator worker created an execute task with a test run");
  const testRun = await prisma.testRun.findUnique({ where: { id: execTask.testRunId } });
  log("test run:", { id: testRun.id, status: testRun.status, startedAt: testRun.startedAt, finishedAt: testRun.finishedAt, summary: testRun.summary, reportPath: testRun.reportPath });
  assert.ok(testRun.startedAt && testRun.finishedAt, "the test-run worker executed the run");

  // 4. Actual Playwright results were persisted.
  const results = await prisma.testResult.findMany({ where: { runId: testRun.id }, include: { testCase: { select: { title: true } } } });
  log("persisted results:", results.map((r: any) => `${r.status} ${r.durationMs}ms ${r.testCase.title}`));
  assert.equal(results.length, 4);
  assert.equal(results.filter((r: any) => r.status === "passed").length, 3);
  const failed = results.find((r: any) => r.status === "failed");
  assert.match(failed.testCase.title, /deliberate product-style failure/);
  assert.match(failed.message ?? "", /Shop - Sale/, "the failure message is Playwright's own assertion output");
  assert.ok(results.every((r: any) => typeof r.durationMs === "number"), "durations measured by Playwright");
  assert.ok(testRun.reportPath && fs.existsSync(testRun.reportPath), `Playwright JSON report on disk (${testRun.reportPath})`);
  const pwReport = JSON.parse(fs.readFileSync(testRun.reportPath, "utf8"));
  assert.ok(pwReport.config && pwReport.suites, "it is a genuine Playwright JSON report");

  // Metering: root admitted by /v1, child test run attributed by the worker - nothing counted twice.
  const reservations = await prisma.usageReservation.findMany({ where: { orgId: F.org } });
  log("ledger:", reservations.map((r: any) => `${r.sourceType}:${r.decision}:units=${r.units}:publish=${r.publishState}`));
  assert.equal(reservations.filter((r: any) => r.sourceType === "operator_job" && r.units === 1).length, 1);
  assert.ok(reservations.some((r: any) => r.sourceType === "test_run" && r.decision === "child" && r.units === 0));

  // 5. Results + permitted evidence through the public API.
  assert.equal(report.results.length, 4);
  assert.match(fs.readFileSync(junit, "utf8"), /<testsuites name="testmind" tests="4" failures="1"/);
  const evidence = JSON.parse(fs.readFileSync(path.join(evidenceDir, "evidence.json"), "utf8"));
  log("evidence via API:", JSON.stringify(evidence).slice(0, 300));
  assert.ok(Array.isArray(evidence.runs) && evidence.runs.includes(testRun.id), "the evidence endpoint references the worker's test run");

  // 6. The CLI gate evaluated the ACTUAL results.
  assert.equal(report.gate.metrics.total, 4);
  assert.equal(report.gate.metrics.passed, 3);
  assert.equal(report.gate.metrics.failed, 1);
  assert.equal(report.gate.metrics.passRate, 75);
  assert.equal(run.code, 0, "passRate>=75 passes on 3/4");
  assert.ok(!(run.out + run.err).includes(F.key), "API key never printed");
  const strict = await cli(["results", execId, "--gate", "failed<=0"]);
  assert.equal(strict.code, 1, "a zero-failure gate fails the build on the same real results");

  // Hardening 2: lifecycle vs test outcome, from the real persisted results.
  log("execution lifecycle/outcome:", report.execution.status, report.execution.lifecycle, JSON.stringify(report.execution.outcome));
  assert.equal(report.execution.lifecycle, "completed");
  assert.deepEqual(report.execution.outcome, { result: "failed", total: 4, passed: 3, failed: 1, skipped: 0, errors: 0, complete: true, infrastructureError: null });
  assert.match(run.out, /Test outcome: failed - 4 total, 3 passed, 1 failed/);

  // Hardening 1: the worker's egress proxy stopped the fixture page's calls to the forbidden service.
  log("forbidden service hits:", forbiddenHits.length);
  assert.deepEqual(forbiddenHits, [], "no connection from the browser ever reached the forbidden local service");
  const egressFile = path.join(path.dirname(testRun.reportPath), "egress.json");
  assert.ok(fs.existsSync(egressFile), "the live worker ran the egress proxy (current code loaded)");
  const egress = JSON.parse(fs.readFileSync(egressFile, "utf8"));
  log("worker egress record:", JSON.stringify(egress));
  assert.ok(egress.allowedConnections >= 1);
  assert.ok(egress.denied.some((d: any) => `${d.host}:${d.port}` === F.forbiddenHostPort), "denial recorded by the worker");

  // Hardening 3: Playwright screenshot and redacted logs downloaded through /v1 by the CLI.
  const art = JSON.parse(fs.readFileSync(path.join(evidenceDir, "artifacts.json"), "utf8"));
  log("artifacts via API:", art.artifacts.map((a: any) => `${a.kind}:${a.name}:${a.saved ? "saved" : a.skipped}`));
  const shot = art.artifacts.find((a: any) => a.kind === "screenshot" && a.saved);
  assert.ok(shot, "the failure screenshot Playwright captured was downloaded");
  const png = fs.readFileSync(path.join(evidenceDir, shot.saved));
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.ok(art.artifacts.some((a: any) => a.name === "stdout.txt" && a.saved && a.policy === "redacted"));
  assert.ok(!art.artifacts.some((a: any) => /egress|report\.json|\.auth|allure/.test(a.name)), "only allowlisted evidence is exposed");
});

test("real worker: a target the policy refuses is stopped BY THE WORKER and reported as an infrastructure outcome", { skip: !ENABLED && "set TM_E2E_REAL_WORKER=1 with the local API/worker running" }, async () => {
  const json = path.join(TMP, "blocked.json");
  const r = await cli(["run", "--project", F.projectBlocked, "--suite", F.suiteBlocked, "--json", json, "--poll", "2s", "--timeout", "5m"]);
  assert.equal(r.code, 6, "infrastructure, not a gate decision");
  assert.match(r.err, /produced no test results \(infrastructure error\)/);
  const job = await prisma.operatorJob.findFirst({ where: { projectId: F.projectBlocked }, include: { tasks: true } });
  log("blocked job:", { status: job.status, error: job.error, tasks: job.tasks.map((t: any) => `${t.type}:${t.status}`) });
  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /Outbound policy rejected the test target/);
  assert.equal(await prisma.testRun.count({ where: { projectId: F.projectBlocked } }), 0, "no test run - no browser was ever started");
  const report = JSON.parse(fs.readFileSync(json, "utf8"));
  assert.equal(report.execution.lifecycle, "failed");
  assert.equal(report.execution.outcome.result, "error");
  assert.match(report.execution.outcome.infrastructureError, /Outbound policy/);
});
