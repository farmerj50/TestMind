// REAL-WORKER autonomous QE acceptance (opt-in; not part of the regression suite).
//
//   TM_E2E_REAL_WORKER=1 node --import tsx --test --test-force-exit src/public-api/v1/real-worker-qe.e2e.ts
//
// Same prerequisites as real-worker.e2e.ts (live API with START_WORKERS=1 whose environment approves
// TM_OUTBOUND_DEV_FIXTURES=http://127.0.0.1:47811). The `testmind` CLI, in its own OS process, starts
// an AUTONOMOUS QE run through /v1; the live operator worker discovers the fixture app (browser
// forced through the egress proxy), plans, generates Playwright tests and executes them through the
// test-run worker. Nothing in this test writes results or touches BullMQ.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";

const ENABLED = process.env.TM_E2E_REAL_WORKER === "1";
process.env.TM_API_KEY_PEPPER ??= "e2e-pepper-0123456789abcdef";
const FIXTURE_PORT = Number(process.env.TM_E2E_FIXTURE_PORT ?? 47811);
process.env.TM_OUTBOUND_DEV_FIXTURES ??= `http://127.0.0.1:${FIXTURE_PORT}`;
const PID = process.pid;
const REPO = path.resolve("..", "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tm-e2e-qe-"));
const F: Record<string, any> = {};
let api: FastifyInstance | undefined, fixture: http.Server | undefined, forbidden: http.Server | undefined, base = "", prisma: any;
const forbiddenHits: string[] = [];
const log = (...a: unknown[]) => console.log("[e2e-qe]", ...a);

const page = (title: string, h1: string, body: string) => `<!doctype html><html lang="en"><head><title>${title}</title></head><body>
<nav><a href="/">Home</a> <a href="/products">Products</a> <a href="/about">About</a></nav>
<main><h1>${h1}</h1>${body}</main><img alt="" src="http://${F.forbiddenHostPort}/beacon.gif"></body></html>`;

before(async () => {
  if (!ENABLED) return;
  ({ prisma } = await import("../../prisma.js"));
  const { generateDevKeyPair } = await import("../../lib/licensing/token.js");
  const { issueLicense, createServicePrincipal, grantProject, issueApiKey } = await import("../../lib/licensing/admin.js");
  const { default: publicApiV1 } = await import("./plugin.js");
  const { memoryRateLimiter } = await import("./http.js");

  forbidden = http.createServer((req, res) => { forbiddenHits.push(String(req.url)); res.end(""); });
  forbidden.on("connection", () => forbiddenHits.push("<tcp>"));
  await new Promise<void>((r) => forbidden!.listen(0, "127.0.0.1", r));
  F.forbiddenHostPort = `127.0.0.1:${(forbidden.address() as any).port}`;
  fixture = http.createServer((req, res) => {
    const pages: Record<string, string> = {
      "/": page("Acme Store", "Welcome to Acme", `<p data-testid="tagline">Quality widgets since 1999</p><a href="/products">Browse products</a>`),
      "/products": page("Products - Acme Store", "Products", `<ul data-testid="product-list"><li>Blue widget - $10</li><li>Red widget - $12</li><li>Green widget - $15</li></ul>`),
      "/about": page("About - Acme Store", "About us", `<p>Acme is a family business based in Springfield.</p>`),
    };
    const html = pages[(req.url ?? "/").split("?")[0]];
    res.statusCode = html ? 200 : 404;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html ?? page("Not found", "Page not found", ""));
  });
  await new Promise<void>((r, j) => { fixture!.once("error", j); fixture!.listen(FIXTURE_PORT, "127.0.0.1", r); });
  F.fixtureUrl = `http://127.0.0.1:${FIXTURE_PORT}`;

  F.owner = `e2e-qe-owner-${PID}`;
  await prisma.user.upsert({ where: { id: F.owner }, update: {}, create: { id: F.owner } });
  F.org = (await prisma.organization.create({ data: { name: "E2E QE customer", slug: `e2e-qe-${PID}`, ownerId: F.owner } })).id;
  const keys = generateDevKeyPair();
  await issueLicense({ orgId: F.org, edition: "team", expiresAt: new Date(Date.now() + 86_400_000), signingKeyPem: keys.privateKeyPem, kid: "e2e", actor: { type: "system", id: "e2e" } });
  F.project = (await prisma.project.create({ data: { name: "E2E QE fixture store", repoUrl: F.fixtureUrl, ownerId: F.owner, orgId: F.org } })).id;
  const sp = await createServicePrincipal({ orgId: F.org, name: "e2e-qe-ci", scopes: ["projects:read", "qe:write", "qe:read", "executions:read", "executions:write", "artifacts:read"], actor: { type: "user", id: F.owner } });
  await grantProject({ principalId: sp.id, projectId: F.project, permissions: ["execute"], actor: { type: "user", id: F.owner } });
  F.principal = sp.id;
  F.key = (await issueApiKey({ principalId: sp.id, orgId: F.org, actor: { type: "user", id: F.owner } })).token;

  api = Fastify();
  await api.register(publicApiV1, { prefix: "/v1", rateLimiter: memoryRateLimiter() } as any);
  await api.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(api.server.address() as any).port}/v1`;
  log("fixture:", F.fixtureUrl, "| /v1:", base);
});

after(async () => {
  if (!ENABLED) return;
  await api?.close();
  await new Promise((r) => (fixture ? fixture.close(r) : r(null)));
  await new Promise((r) => (forbidden ? forbidden.close(r) : r(null)));
  const { Prisma } = await import("@prisma/client");
  const { CURATED_ROOT, GENERATED_ROOT, REPORT_ROOT } = await import("../../lib/storageRoots.js");
  const jobs = (await prisma.operatorJob.findMany({ where: { projectId: F.project }, select: { id: true } })).map((j: any) => j.id);
  // Remove every row this project produced (any model with a projectId), retrying for FK order.
  const models = Prisma.dmmf.datamodel.models.filter((m: any) => m.name !== "Project" && m.fields.some((f: any) => f.name === "projectId"));
  const lower = (n: string) => n[0].toLowerCase() + n.slice(1);
  for (let pass = 0; pass < 6; pass++) {
    await prisma.testHealingAttempt.deleteMany({ where: { run: { projectId: F.project } } }).catch(() => {});
    for (const m of ["operatorDecision", "operatorApproval", "operatorArtifact"]) await prisma[m].deleteMany({ where: { jobId: { in: jobs } } }).catch(() => {});
    await prisma.operatorTask.deleteMany({ where: { jobId: { in: jobs }, parentTaskId: { not: null } } }).catch(() => {});
    await prisma.operatorTask.deleteMany({ where: { jobId: { in: jobs } } }).catch(() => {});
    await prisma.operatorJob.deleteMany({ where: { id: { in: jobs } } }).catch(() => {});
    await prisma.testResult.deleteMany({ where: { run: { projectId: F.project } } }).catch(() => {});
    for (const m of models) await prisma[lower(m.name)]?.deleteMany({ where: { projectId: F.project } }).catch(() => {});
    if (await prisma.project.deleteMany({ where: { id: F.project } }).then(() => true, () => false)) break;
  }
  await prisma.idempotencyRecord.deleteMany({ where: { principalId: F.principal } }).catch(() => {});
  await prisma.usageReservation.deleteMany({ where: { orgId: F.org } }).catch(() => {});
  await prisma.usageCounter.deleteMany({ where: { orgId: F.org } }).catch(() => {});
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: F.org } }).catch(() => {});
  await prisma.organization.deleteMany({ where: { id: F.org } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: F.owner } }).catch(() => {});
  fs.rmSync(path.join(CURATED_ROOT, `agent-${F.project}`), { recursive: true, force: true });
  for (const d of fs.existsSync(GENERATED_ROOT) ? fs.readdirSync(GENERATED_ROOT) : []) fs.rmSync(path.join(GENERATED_ROOT, d, F.project), { recursive: true, force: true });
  for (const j of jobs) fs.rmSync(path.join(REPORT_ROOT, "qe", j), { recursive: true, force: true });
  log("cleanup: project rows left =", await prisma.project.count({ where: { id: F.project } }));
  fs.rmSync(TMP, { recursive: true, force: true });
  await prisma.$disconnect();
});

function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", "packages/sdk/src/cli.ts", ...args], { cwd: REPO, env: { ...process.env, TESTMIND_API_KEY: F.key, TESTMIND_API_URL: base, GITHUB_RUN_ID: "", CI_JOB_ID: "", BUILD_TAG: "", BUILD_BUILDID: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; process.stdout.write(`  [cli] ${d}`); });
    p.stderr.on("data", (d) => { err += d; process.stdout.write(`  [cli:err] ${d}`); });
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

test("real worker: autonomous QE through /v1 - discovery, plan, generation, Playwright execution, outcome, evidence", { skip: !ENABLED && "set TM_E2E_REAL_WORKER=1 with the local API/worker running" }, async () => {
  const json = path.join(TMP, "qe.json"), evidenceDir = path.join(TMP, "evidence");
  const started = Date.now();
  const r = await cli(["run", "--project", F.project, "--qe", F.fixtureUrl, "--gate", "total>=1", "--json", json, "--artifacts-dir", evidenceDir, "--poll", "3s", "--timeout", "20m"]);
  log(`CLI finished in ${Math.round((Date.now() - started) / 1000)}s with exit ${r.code}`);
  assert.ok([0, 1].includes(r.code), `the run finished and the gate was evaluated (exit ${r.code})`);
  const report = JSON.parse(fs.readFileSync(json, "utf8"));
  const exec = report.execution;
  log("execution:", { kind: exec.kind, status: exec.status, lifecycle: exec.lifecycle, outcome: exec.outcome, error: exec.error });
  assert.equal(exec.kind, "autonomous_qe");

  const job = await prisma.operatorJob.findUnique({ where: { id: exec.id }, include: { tasks: { orderBy: { createdAt: "asc" } } } });
  const stages = job.tasks.filter((t: any) => t.type === "stage").map((t: any) => `${t.stageKey}:${t.outcome}`);
  log("stages:", stages);
  assert.equal(job.actorType, "service");
  assert.equal(job.requestedBy, null);
  assert.ok(job.finishedAt, "the live operator worker finished the run");
  assert.ok(stages.includes("discovery:succeeded"), "discovery reached the approved fixture through the egress proxy");

  const runIds = [...new Set(job.tasks.map((t: any) => t.testRunId).filter(Boolean))] as string[];
  const runs = await prisma.testRun.findMany({ where: { id: { in: runIds } } });
  const results = await prisma.testResult.findMany({ where: { runId: { in: runIds } }, include: { testCase: { select: { title: true } } } });
  log("test runs:", runs.map((x: any) => `${x.id}:${x.status}`), "results:", results.map((x: any) => `${x.status} ${x.testCase.title}`));
  assert.ok(results.length >= 1, "generated Playwright tests were executed by the test-run worker and persisted");
  // Final state per generated test (the latest run wins; earlier attempts are history, not extra tests).
  const order = new Map<string, number>(runs.sort((a: any, b: any) => a.createdAt - b.createdAt).map((x: any, i: number) => [x.id, i] as [string, number]));
  const final = new Map<string, any>();
  for (const x of results.sort((a: any, b: any) => (order.get(a.runId)! - order.get(b.runId)!) || (a.createdAt - b.createdAt))) final.set(x.testCaseId, x);
  const count = (s: string) => [...final.values()].filter((x: any) => x.status === s).length;
  log("final per-test state:", { tests: final.size, passed: count("passed"), failed: count("failed"), attempts: results.length });
  assert.equal(exec.outcome.total, final.size, "outcome counts each test once (its final result), not every attempt");
  assert.equal(exec.outcome.passed, count("passed"));
  assert.equal(exec.outcome.failed, count("failed"));
  assert.equal(report.results.length, final.size);

  for (const run of runs) {
    const egressFile = run.reportPath ? path.join(path.dirname(run.reportPath), "egress.json") : null;
    if (egressFile && fs.existsSync(egressFile)) {
      const e = JSON.parse(fs.readFileSync(egressFile, "utf8"));
      log(`egress ${run.id}:`, { allowed: e.allowedConnections, denied: e.denied.length });
      assert.equal(e.policy, "test_target");
    } else log(`egress ${run.id}: no egress record (reportPath ${run.reportPath})`);
  }
  assert.ok(runs.some((x: any) => x.reportPath && fs.existsSync(path.join(path.dirname(x.reportPath), "egress.json"))), "QE test runs executed under the egress proxy");
  assert.deepEqual(forbiddenHits, [], "neither the crawler nor the generated tests reached the forbidden local service");

  const art = fs.existsSync(path.join(evidenceDir, "artifacts.json")) ? JSON.parse(fs.readFileSync(path.join(evidenceDir, "artifacts.json"), "utf8")) : null;
  log("artifacts:", art?.artifacts?.map((a: any) => `${a.kind}:${a.saved ? "saved" : a.skipped}`) ?? art);
  assert.ok(art?.artifacts?.some((a: any) => a.kind === "log" && a.saved), "run logs retrievable through /v1");
  assert.ok(!(r.out + r.err).includes(F.key), "API key never printed");
});
