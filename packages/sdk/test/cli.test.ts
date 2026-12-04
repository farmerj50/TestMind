import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main, EXIT, ciIdempotencyKey, parseDuration } from "../src/cli.js";
import { API_VERSION } from "../src/types.js";

const KEY = "tm_0123456789abcdef_" + "k".repeat(48);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tm-cli-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

type Route = (method: string, url: URL, body: any) => { status: number; body?: unknown; text?: string } | undefined;
function server(route: Route) {
  const calls: Array<{ method: string; path: string; headers: Record<string, string>; body: any }> = [];
  const fetchFn = (async (url: URL, init: any) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: url.pathname + url.search, headers: init.headers, body });
    const r = route(init.method, url, body) ?? { status: 404, body: { error: { code: "not_found", message: "Resource not found", requestId: "r" } } };
    return new Response(r.text ?? JSON.stringify(r.body ?? {}), { status: r.status, headers: { "testmind-api-version": API_VERSION, "content-type": r.text ? "application/xml" : "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
const exec = (status: string, extra: Record<string, unknown> = {}) => ({ id: "e1", projectId: "p1", kind: "operator_qa", status, objective: null, error: null, suiteId: "s1", baseUrl: null, retryOf: null, startedBy: "service_principal", createdAt: "t0", startedAt: null, finishedAt: null, ...extra });
const results = (statuses: string[]) => ({ execution: exec("succeeded"), runs: [], results: statuses.map((s, i) => ({ id: `r${i}`, runId: "run1", testCaseId: `tc${i}`, title: `test ${i}`, status: s, durationMs: 10, message: s === "failed" ? "expect(x).toBe(y)" : null })) });

function happy(finalStatus: string, statuses: string[]) {
  let polls = 0;
  return server((method, url) => {
    const p = url.pathname;
    if (method === "POST" && p === "/v1/projects/p1/executions") return { status: 202, body: { execution: exec("queued") } };
    if (method === "POST" && p === "/v1/projects/p1/qe-runs") return { status: 202, body: { qeRun: exec("queued", { kind: "autonomous_qe" }) } };
    if (p === "/v1/executions/e1/events") return { status: 200, body: { events: [], cursor: null } };
    if (p === "/v1/executions/e1") return { status: 200, body: { execution: exec(++polls < 2 ? "running" : finalStatus) } };
    if (p === "/v1/executions/e1/results" && url.searchParams.get("format") === "junit") return { status: 200, text: `<testsuites tests="${statuses.length}"/>` };
    if (p === "/v1/executions/e1/results") return { status: 200, body: results(statuses) };
    if (p === "/v1/executions/e1/evidence") return { status: 200, body: { artifacts: [{ id: "a1", type: "screenshot" }], runs: ["run1"] } };
    if (method === "POST" && p === "/v1/executions/e1/cancel") return { status: 200, body: { ok: true } };
    return undefined;
  });
}
function run(args: string[], s: ReturnType<typeof server>, env: Record<string, string> = {}) {
  const out: string[] = [], err: string[] = [];
  return main(args, { out: (x) => out.push(x), err: (x) => err.push(x), env: { TESTMIND_API_KEY: KEY, TESTMIND_API_URL: "https://tm.example/v1", ...env } }, { fetch: s.fetchFn, sleep: async () => {} })
    .then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
}

test("exit 0: gates pass; JUnit, JSON and evidence written; key never printed", async () => {
  const s = happy("succeeded", ["passed", "passed"]);
  const junit = path.join(TMP, "out", "junit.xml"), json = path.join(TMP, "out", "r.json"), dir = path.join(TMP, "art");
  const r = await run(["run", "--project", "p1", "--suite", "s1", "--gate", "passRate>=100,total>=2", "--junit", junit, "--json", json, "--artifacts-dir", dir, "--poll", "1ms"], s);
  assert.equal(r.code, EXIT.OK, r.err);
  assert.match(r.out, /Quality gate: PASSED/);
  assert.match(fs.readFileSync(junit, "utf8"), /<testsuites/);
  const report = JSON.parse(fs.readFileSync(json, "utf8"));
  assert.equal(report.gate.passed, true);
  assert.equal(report.results.length, 2);
  assert.ok(fs.existsSync(path.join(dir, "evidence.json")));
  assert.ok(!(r.out + r.err).includes(KEY));
  assert.equal(s.calls[0].body.suiteId, "s1");
});

test("exit 1: a gate fails on real results (default gate: any failure fails)", async () => {
  const r = await run(["run", "--project", "p1", "--poll", "1ms"], happy("failed", ["passed", "failed"]));
  assert.equal(r.code, EXIT.GATE_FAILED);
  assert.match(r.out, /FAIL  failed<=0  \(actual 1\)/);
  assert.equal((await run(["run", "--project", "p1", "--gate", "passRate>=50", "--poll", "1ms"], happy("failed", ["passed", "failed"]))).code, EXIT.OK, "custom gate tolerates it");
});

test("exit 2: usage and configuration errors (including secrets on the command line)", async () => {
  const s = happy("succeeded", ["passed"]);
  assert.equal((await run(["run"], s)).code, EXIT.USAGE);
  assert.equal((await run(["run", "--project", "p1", "--gate", "coverage>=1"], s)).code, EXIT.USAGE);
  assert.equal((await run(["run", "--project", "p1", "--timeout", "soon"], s)).code, EXIT.USAGE);
  const leak = await run(["run", "--project", "p1", "--api-key", KEY], s);
  assert.equal(leak.code, EXIT.USAGE);
  assert.ok(!leak.err.includes(KEY));
  assert.equal(await main(["run", "--project", "p1"], { out() {}, err() {}, env: {} }, { fetch: s.fetchFn }), EXIT.USAGE, "no key in env");
  assert.equal((await run(["frobnicate"], s)).code, EXIT.USAGE);
});

test("exit 3: authentication, scope, entitlement and not-visible project", async () => {
  for (const [status, code] of [[401, "unauthorized"], [403, "insufficient_scope"], [403, "entitlement_limit"], [404, "not_found"]] as const) {
    const s = server(() => ({ status, body: { error: { code, message: "no", requestId: "req-9" } } }));
    const r = await run(["run", "--project", "p1"], s);
    assert.equal(r.code, EXIT.AUTH, `${status} ${code}`);
    assert.match(r.err, /request req-9/);
  }
});

test("exit 4: timeout cancels the remote execution (unless --no-cancel-on-timeout)", async () => {
  const stuck = () => server((m, url) => url.pathname.endsWith("/executions") ? { status: 202, body: { execution: exec("queued") } } : url.pathname.endsWith("/events") ? { status: 200, body: { events: [], cursor: null } } : url.pathname === "/v1/executions/e1" ? { status: 200, body: { execution: exec("running") } } : url.pathname.endsWith("/cancel") ? { status: 200, body: { ok: true } } : undefined);
  const s = stuck();
  assert.equal((await run(["run", "--project", "p1", "--timeout", "0s"], s)).code, EXIT.TIMEOUT);
  assert.ok(s.calls.some((c) => c.method === "POST" && c.path === "/v1/executions/e1/cancel"));
  const s2 = stuck();
  assert.equal((await run(["run", "--project", "p1", "--timeout", "0s", "--no-cancel-on-timeout"], s2)).code, EXIT.TIMEOUT);
  assert.ok(!s2.calls.some((c) => c.path.endsWith("/cancel")));
});

test("exit 5: canceled execution; exit 6: failed before any test ran, or server unreachable", async () => {
  assert.equal((await run(["run", "--project", "p1", "--poll", "1ms"], happy("canceled", []))).code, EXIT.CANCELED);
  const infra = await run(["run", "--project", "p1", "--poll", "1ms"], happy("failed", []));
  assert.equal(infra.code, EXIT.INFRA);
  assert.match(infra.err, /produced no test results \(infrastructure error\)/);
  const down = server(() => { throw new TypeError("fetch failed"); });
  assert.equal((await run(["entitlements"], down)).code, EXIT.INFRA);
});

test("QE runs, results/cancel subcommands, and CI-derived idempotency keys", async () => {
  const s = happy("partial", ["passed", "passed", "passed"]);
  const r = await run(["run", "--project", "p1", "--qe", "https://app.example.com", "--gate", "passRate>=90", "--poll", "1ms"], s, { GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "qa" });
  assert.equal(r.code, EXIT.OK, r.err);
  const start = s.calls.find((c) => c.path === "/v1/projects/p1/qe-runs")!;
  assert.deepEqual(start.body, { inputKind: "app_url", input: "https://app.example.com" });
  assert.equal(start.headers["idempotency-key"], ciIdempotencyKey({ GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "qa" }, JSON.stringify({ project: "p1", qe: "https://app.example.com" })), "a re-run of the same CI attempt reuses the key");
  assert.notEqual(ciIdempotencyKey({ GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2" }, "x"), ciIdempotencyKey({ GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1" }, "x"), "a new attempt starts new work");
  for (const env of [{ CI_PIPELINE_ID: "1", CI_JOB_ID: "2" }, { BUILD_TAG: "jenkins-x-5" }, { BUILD_BUILDID: "9" }]) assert.match(ciIdempotencyKey(env, "x")!, /^ci-[0-9a-f]{40}$/);
  assert.equal(ciIdempotencyKey({}, "x"), undefined);
  const done = happy("succeeded", ["passed"]);
  await run(["results", "e1"], done); // first poll of this fixture reports "running"
  assert.equal((await run(["results", "e1"], done)).code, EXIT.OK, "results gates an already-finished execution");
  assert.equal((await run(["results", "e1"], happy("succeeded", ["passed"]))).code, EXIT.USAGE, "an unfinished execution is not gated");
  assert.equal((await run(["cancel", "e1"], happy("succeeded", []))).code, EXIT.OK);
  assert.equal(parseDuration("1.5m"), 90_000);
});

test("a QE run that finished blocked (needs human action) is terminal: no wait-until-timeout, gates evaluated", async () => {
  const s = server((method, url) => {
    const p = url.pathname;
    if (method === "POST" && p === "/v1/projects/p1/qe-runs") return { status: 202, body: { qeRun: exec("queued", { kind: "autonomous_qe" }) } };
    if (p === "/v1/executions/e1/events") return { status: 200, body: { events: [], cursor: null } };
    if (p === "/v1/executions/e1") return { status: 200, body: { execution: exec("blocked", { kind: "autonomous_qe", lifecycle: "blocked", finishedAt: "t1" }) } };
    if (p === "/v1/executions/e1/results") return { status: 200, body: { execution: exec("blocked", { lifecycle: "blocked", outcome: { result: "not_run", total: 0, passed: 0, failed: 0, skipped: 0, errors: 0, complete: false, infrastructureError: null } }), runs: [], results: [] } };
    return undefined;
  });
  const r = await run(["run", "--project", "p1", "--qe", "https://app.example.com", "--gate", "total>=1", "--poll", "1ms", "--timeout", "5s"], s);
  assert.equal(r.code, EXIT.GATE_FAILED, r.err);
  assert.match(r.out, /lifecycle blocked/);
  // An approval wait (status blocked, lifecycle waiting) is NOT terminal.
  const waiting = server((_m, url) => url.pathname === "/v1/executions/e1" ? { status: 200, body: { execution: exec("blocked", { lifecycle: "waiting" }) } } : undefined);
  assert.equal((await run(["results", "e1"], waiting)).code, EXIT.USAGE, "not finished yet");
});
