// Provable no-bypass: nothing can start billable work except through the admission gate.
// Static scans over the source tree + runtime checks of every exported queue entry point.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(process.cwd(), "src");
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") walk(p, out); }
    else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const files = walk(SRC).map((p) => ({ file: rel(p), text: fs.readFileSync(p, "utf8") }));
const queueTs = files.find((f) => f.file === "runner/queue.ts")!.text;

test("(a) no file outside runner/queue.ts constructs a BullMQ Queue or adds jobs to one", () => {
  const offenders: string[] = [];
  for (const f of files) {
    if (f.file === "runner/queue.ts") continue;
    if (/\bnew\s+Queue\s*[<(]/.test(f.text)) offenders.push(`${f.file}: new Queue`);
    for (const m of f.text.matchAll(/\b(\w*[Qq]ueue)\s*\.\s*(add|addBulk)\s*\(/g)) offenders.push(`${f.file}: ${m[1]}.${m[2]}(`);
  }
  assert.deepEqual(offenders, []);
});

test("(b) every exported work-starting enqueue in queue.ts takes explicit metering and goes through admitAndPublish", () => {
  const INFRASTRUCTURE = new Set(["enqueueAllureGenerate"]); // post-processing of an admitted run
  const fns = [...queueTs.matchAll(/export async function (enqueue\w+)\(([^)]*)\)\s*\{([\s\S]*?)\n\}/g)];
  assert.ok(fns.length >= 7, `found ${fns.length} enqueue functions`);
  for (const [, name, params, body] of fns) {
    if (INFRASTRUCTURE.has(name)) { assert.ok(!/admitAndPublish/.test(body), `${name} is classified as infrastructure`); continue; }
    assert.match(params, /metering: Metering/, `${name} must take a required metering argument`);
    assert.match(body, /admitAndPublish\(/, `${name} must go through the admission gate`);
    assert.match(body, /requireMetering\(/, `${name} must validate attribution at runtime`);
  }
  // Direct queue writes inside queue.ts are only the gate's publisher and classified infrastructure.
  const adds = [...queueTs.matchAll(/(\w+)\.add\(/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(adds)].sort(), ["allureQueue", "q", "scheduleQueue"].sort());
});

test("(c) in-process executors (no queue) are admitted through the same gate", () => {
  const executors = files.filter((f) => /\bawait runTests\(|\bawait runAdapter\(|=\s*runAdapter\(/.test(f.text)).map((f) => f.file).sort();
  // worker.ts only executes work that was already admitted when it was published to the run queue.
  const ADMITTED_ELSEWHERE = new Set(["runner/worker.ts"]);
  for (const f of executors) {
    if (ADMITTED_ELSEWHERE.has(f)) continue;
    assert.match(files.find((x) => x.file === f)!.text, /admitAndPublish\(/, `${f} executes tests in-process and must call admitAndPublish`);
  }
  assert.deepEqual(executors, ["routes/run.ts", "runner/worker.ts", "testmind/routes.ts"]);
});

test("(d) legacy, scheduler, workflow, Jenkins, CI-entrypoint and orchestrator paths start work only via gated enqueue functions", () => {
  const callers = ["runner/scheduler.ts", "routes/workflows.ts", "runner/workflow-handlers.ts", "routes/jenkins.ts", "runner/ci-entrypoint.ts", "runner/agent-orchestrator.ts", "runner/operator-worker.ts", "runner/self-heal-worker.ts", "routes/agent.ts"];
  for (const c of callers) {
    const t = files.find((f) => f.file === c)!.text;
    assert.match(t, /\benqueue(Run|OperatorJob|SelfHeal|SecurityScan|ApiTestRun|EvaluationRun|AgentSession)\(/, `${c} should start work through a gated enqueue function`);
  }
  // Each call passes an explicit attribution literal (root/child/resume) or a typed Metering value.
  const calls = files.flatMap((f) => [...f.text.matchAll(/\benqueue(?:Run|OperatorJob|SelfHeal|SecurityScan|ApiTestRun|EvaluationRun|AgentSession)\(/g)].map((m) => ({ f: f.file, at: m.index! })));
  for (const { f, at } of calls) {
    if (f === "runner/queue.ts") continue;
    const text = files.find((x) => x.file === f)!.text.slice(at, at + 1200);
    assert.match(text, /kind: "(root|child|resume)"|kind: '(root|child|resume)'|input\.metering|metering:/, `${f}: call at offset ${at} lacks explicit attribution`);
  }
});

test("runtime: every exported enqueue throws without attribution (defense beyond the type checker)", async () => {
  const q = await import("../../runner/queue.js");
  const cases: Array<[string, () => Promise<unknown>]> = [
    ["enqueueRun", () => (q.enqueueRun as any)("x", { projectId: "p" })],
    ["enqueueOperatorJob", () => (q.enqueueOperatorJob as any)("x")],
    ["enqueueSelfHeal", () => (q.enqueueSelfHeal as any)({ attemptId: "x" })],
    ["enqueueSecurityScan", () => (q.enqueueSecurityScan as any)({ jobId: "x" })],
    ["enqueueApiTestRun", () => (q.enqueueApiTestRun as any)({ runId: "x" })],
    ["enqueueEvaluationRun", () => (q.enqueueEvaluationRun as any)({ runId: "x" })],
    ["enqueueAgentSession", () => (q.enqueueAgentSession as any)({ sessionId: "x" })],
  ];
  for (const [name, call] of cases) await assert.rejects(call(), /explicit metering attribution is required/, name);
});
