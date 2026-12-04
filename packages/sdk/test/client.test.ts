import test from "node:test";
import assert from "node:assert/strict";
import { TestMindClient, AuthenticationError, PermissionError, EntitlementError, NotFoundError, RateLimitError, ServerError, NetworkError, ValidationError, ConflictError, TimeoutError, parseGates, evaluateGates, DEFAULT_GATES, API_VERSION } from "../src/index.js";

const KEY = "tm_0123456789abcdef_" + "s".repeat(48);
type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function mock(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | Error>) {
  const calls: Call[] = [];
  const fetchFn = (async (url: URL, init: any) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
    const r = responses.shift() ?? { status: 500 };
    if (r instanceof Error) throw r;
    const h = new Headers({ "testmind-api-version": API_VERSION, ...(r.headers ?? {}) });
    return new Response(r.body === undefined ? null : typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status, headers: h });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
const client = (m: ReturnType<typeof mock>, extra: Record<string, unknown> = {}) => new TestMindClient({ apiKey: KEY, baseUrl: "https://tm.example/v1", fetch: m.fetchFn, sleep: async () => {}, ...extra });
const err = (code: string, message = "x") => ({ error: { code, message, requestId: "req-1" } });

test("requires a well-formed API key and never reveals it", () => {
  delete process.env.TESTMIND_API_KEY;
  assert.throws(() => new TestMindClient({}), /API key/);
  assert.throws(() => new TestMindClient({ apiKey: "nope" }), /API key/);
  const c = client(mock([]));
  assert.ok(!JSON.stringify(c).includes(KEY) && !String(Object.values(c)).includes(KEY));
});

test("maps API errors to typed errors with code and request id", async () => {
  const cases: Array<[number, string, any]> = [[401, "unauthorized", AuthenticationError], [403, "insufficient_scope", PermissionError], [403, "entitlement_limit", EntitlementError], [403, "license_inactive", EntitlementError], [404, "not_found", NotFoundError], [400, "invalid_request", ValidationError], [422, "idempotency_key_reused", ValidationError], [409, "invalid_state", ConflictError]];
  for (const [status, code, Cls] of cases) {
    const e = await client(mock([{ status, body: err(code) }])).projects.list().catch((x) => x);
    assert.ok(e instanceof Cls, `${status} ${code} -> ${e?.name}`);
    assert.equal(e.code, code);
    assert.equal(e.requestId, "req-1");
    assert.ok(!e.message.includes(KEY));
  }
});

test("GET retries transient failures (network, 5xx, 429 honouring Retry-After) and then succeeds", async () => {
  const slept: number[] = [];
  const m = mock([new TypeError("fetch failed"), { status: 503, body: err("internal_error") }, { status: 429, body: err("rate_limited"), headers: { "retry-after": "7" } }, { status: 200, body: { projects: [{ id: "p1", name: "A" }] } }]);
  const c = new TestMindClient({ apiKey: KEY, baseUrl: "https://tm.example/v1", fetch: m.fetchFn, maxRetries: 3, sleep: async (ms) => { slept.push(ms); } });
  assert.deepEqual(await c.projects.list(), [{ id: "p1", name: "A" }]);
  assert.equal(m.calls.length, 4);
  assert.equal(slept[2], 7000, "Retry-After respected");
  assert.equal(m.calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(m.calls[0].headers["testmind-api-version"], API_VERSION);
});

test("work-creating POSTs retry with the SAME Idempotency-Key; non-idempotent POSTs are not retried", async () => {
  const m = mock([{ status: 502, body: err("internal_error") }, { status: 202, body: { execution: { id: "e1", status: "queued" } } }]);
  const exec = await client(m).executions.start("p1", { suiteId: "s1" });
  assert.equal(exec.id, "e1");
  assert.equal(m.calls.length, 2);
  assert.ok(m.calls[0].headers["idempotency-key"]);
  assert.equal(m.calls[0].headers["idempotency-key"], m.calls[1].headers["idempotency-key"], "one key across retries -> no duplicate work");
  assert.equal(JSON.parse(m.calls[0].body!).suiteId, "s1");
  const m2 = mock([{ status: 503, body: err("internal_error") }]);
  await assert.rejects(client(m2).executions.cancel("e1"), ServerError);
  assert.equal(m2.calls.length, 1, "cancel is not blindly retried");
  const m3 = mock([{ status: 202, body: { execution: { id: "e2" } } }]);
  await client(m3).executions.start("p1", {}, { idempotencyKey: "ci-build-42" });
  assert.equal(m3.calls[0].headers["idempotency-key"], "ci-build-42", "caller-supplied key is used");
});

test("gives up after maxRetries with a typed error; network failures become NetworkError", async () => {
  await assert.rejects(client(mock([{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }])).projects.list(), ServerError);
  await assert.rejects(client(mock([new TypeError("x"), new TypeError("x"), new TypeError("x"), new TypeError("x")])).projects.list(), NetworkError);
  const rl = await client(mock([{ status: 429, body: err("rate_limited"), headers: { "retry-after": "3" } }]), { maxRetries: 0 }).projects.list().catch((e) => e);
  assert.ok(rl instanceof RateLimitError);
  assert.equal(rl.retryAfterSeconds, 3);
});

test("reports a server API version mismatch once", async () => {
  const seen: string[] = [];
  const m = mock([{ status: 200, body: { projects: [] }, headers: { "testmind-api-version": "2027-01-01" } }, { status: 200, body: { projects: [] }, headers: { "testmind-api-version": "2027-01-01" } }]);
  const c = client(m, { onVersionMismatch: (s: string) => seen.push(s) });
  await c.projects.list(); await c.projects.list();
  assert.deepEqual(seen, ["2027-01-01"]);
  assert.equal(c.serverApiVersion, "2027-01-01");
});

test("waitForCompletion polls to a terminal status, streams events, and times out", async () => {
  const m = mock([
    { status: 200, body: { events: [{ at: "t1", type: "execution.started" }], cursor: "t1" } }, { status: 200, body: { execution: { id: "e", status: "running" } } },
    { status: 200, body: { events: [{ at: "t2", type: "execution.succeeded" }], cursor: "t2" } }, { status: 200, body: { execution: { id: "e", status: "succeeded" } } },
  ]);
  const events: string[] = [];
  const done = await client(m).executions.waitForCompletion("e", { onEvent: (e) => events.push(e.type) });
  assert.equal(done.status, "succeeded");
  assert.deepEqual(events, ["execution.started", "execution.succeeded"]);
  assert.match(m.calls[2].url, /after=t1/, "event cursor is carried forward");
  const slow = mock(Array.from({ length: 20 }, () => ({ status: 200, body: { execution: { id: "e", status: "running" } } })));
  await assert.rejects(client(slow).executions.waitForCompletion("e", { timeoutMs: 0 }), TimeoutError);
});

test("quality gates: parsing, evaluation and the default gate", () => {
  const results = { results: [{ status: "passed" }, { status: "passed" }, { status: "passed" }, { status: "failed" }, { status: "skipped" }] as any };
  const r = evaluateGates(results, parseGates("passRate>=75,failed<=1,total>=5"));
  assert.equal(r.passed, true);
  assert.equal(r.metrics.passRate, 75);
  assert.equal(evaluateGates(results, parseGates(DEFAULT_GATES)).passed, false, "default gate fails on any failure");
  assert.equal(evaluateGates({ results: [] }, parseGates(DEFAULT_GATES)).passed, false, "no tests executed is not a pass");
  assert.throws(() => parseGates("coverage>=90"), /Invalid gate/);
  assert.throws(() => parseGates("passRate>>9"), /Invalid gate/);
  assert.throws(() => parseGates(""), /At least one gate/);
});
