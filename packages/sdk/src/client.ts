// TestMind integration API client.
//
// Safety properties:
//  - The API key comes from options or TESTMIND_API_KEY and is never logged or put in errors.
//  - Retries are SAFE: GETs retry on network errors / 429 / 5xx / in-progress; POSTs that create
//    work always carry an Idempotency-Key (generated once per call, reused on every retry), so a
//    retried request replays the original result instead of starting new work.
//  - 429 honours Retry-After; backoff is exponential with jitter and bounded.
import { randomUUID } from "node:crypto";
import { errorFromResponse, NetworkError, TestMindError, TimeoutError } from "./errors.js";
import {
  API_VERSION, isTerminal,
  type ArtifactList, type DownloadedArtifact,
  type Entitlements, type EventsPage, type Execution, type ExecutionEvent, type ExecutionResults, type Project, type ProjectDetail,
  type QeRunInput, type RequestOptions, type StartExecutionInput,
} from "./types.js";

export type TestMindClientOptions = {
  apiKey?: string;
  /** e.g. https://testmind.example.com/v1 (default: TESTMIND_API_URL or http://localhost:8787/v1). */
  baseUrl?: string;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Called once when the server reports a different API version than this SDK targets. */
  onVersionMismatch?: (server: string, client: string) => void;
  /** Test hook: replaces the backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
};

type Method = "GET" | "POST" | "DELETE";

export class TestMindClient {
  readonly baseUrl: string;
  readonly apiVersion = API_VERSION;
  serverApiVersion: string | null = null;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #onVersionMismatch?: (server: string, client: string) => void;
  readonly #sleep: (ms: number) => Promise<void>;
  #warnedVersion = false;

  constructor(opts: TestMindClientOptions = {}) {
    const key = opts.apiKey ?? process.env.TESTMIND_API_KEY ?? "";
    if (!/^tm_[a-z0-9]{16}_[A-Za-z0-9_-]{40,64}$/.test(key)) throw new TestMindError("A TestMind API key (tm_<prefix>_<secret>) is required: pass apiKey or set TESTMIND_API_KEY", { code: "missing_api_key" });
    this.#apiKey = key;
    this.baseUrl = (opts.baseUrl ?? process.env.TESTMIND_API_URL ?? "http://localhost:8787/v1").replace(/\/+$/, "");
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#maxRetries = Math.max(0, opts.maxRetries ?? 3);
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#onVersionMismatch = opts.onVersionMismatch;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Never reveals the key (e.g. when the client is logged). */
  toJSON() { return { baseUrl: this.baseUrl, apiVersion: this.apiVersion }; }

  async request<T>(method: Method, path: string, opts: { body?: unknown; query?: Record<string, string | undefined>; idempotencyKey?: string; signal?: AbortSignal; raw?: boolean } = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const headers: Record<string, string> = { authorization: `Bearer ${this.#apiKey}`, accept: opts.raw ? "*/*" : "application/json", "testmind-api-version": API_VERSION, "user-agent": "testmind-sdk-js/0.1.0" };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    const retryable = method === "GET" || !!opts.idempotencyKey;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetch(url, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, signal: anySignal(opts.signal, this.#timeoutMs) });
      } catch (err: any) {
        if (opts.signal?.aborted) throw new NetworkError("Request aborted", { code: "aborted" });
        if (retryable && attempt < this.#maxRetries) { await this.#sleep(backoff(attempt)); continue; }
        throw new NetworkError(`Could not reach TestMind (${String(err?.name ?? "error")})`, { code: "network_error", retryable: true });
      }
      this.#checkVersion(res.headers.get("testmind-api-version"));
      if (res.ok) return (opts.raw ? await res.text() : res.status === 204 ? undefined : await res.json()) as T;
      const body = await res.json().catch(() => null);
      const err = errorFromResponse(res.status, body, res.headers);
      if (err.retryable && retryable && attempt < this.#maxRetries) {
        await this.#sleep(res.status === 429 ? Math.min(60, Number(res.headers.get("retry-after")) || 1) * 1000 : backoff(attempt));
        continue;
      }
      throw err;
    }
  }

  /**
   * Binary GET with a hard byte cap: the body is streamed and abandoned as soon as it exceeds
   * maxBytes, so a misbehaving server cannot exhaust client memory. Retries like any GET.
   */
  async download(path: string, maxBytes: number): Promise<DownloadedArtifact> {
    const url = new URL(this.baseUrl + path);
    const headers = { authorization: `Bearer ${this.#apiKey}`, accept: "*/*", "testmind-api-version": API_VERSION, "user-agent": "testmind-sdk-js/0.1.0" };
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try { res = await this.#fetch(url, { method: "GET", headers, signal: anySignal(undefined, this.#timeoutMs) }); }
      catch (err: any) {
        if (attempt < this.#maxRetries) { await this.#sleep(backoff(attempt)); continue; }
        throw new NetworkError(`Could not reach TestMind (${String(err?.name ?? "error")})`, { code: "network_error", retryable: true });
      }
      this.#checkVersion(res.headers.get("testmind-api-version"));
      if (!res.ok) {
        const err = errorFromResponse(res.status, await res.json().catch(() => null), res.headers);
        if (err.retryable && attempt < this.#maxRetries) { await this.#sleep(res.status === 429 ? Math.min(60, Number(res.headers.get("retry-after")) || 1) * 1000 : backoff(attempt)); continue; }
        throw err;
      }
      const tooLarge = () => new TestMindError(`Artifact exceeds maxBytes (${maxBytes})`, { code: "artifact_too_large" });
      if (Number(res.headers.get("content-length") ?? 0) > maxBytes) { await res.body?.cancel().catch(() => {}); throw tooLarge(); }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = res.body?.getReader();
      if (reader) for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) { await reader.cancel().catch(() => {}); throw tooLarge(); }
        chunks.push(value);
      }
      const data = new Uint8Array(size);
      let off = 0;
      for (const c of chunks) { data.set(c, off); off += c.length; }
      const filename = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "artifact";
      return { data, contentType: res.headers.get("content-type") ?? "application/octet-stream", filename, kind: res.headers.get("x-testmind-artifact-kind") ?? "unknown", policy: res.headers.get("x-testmind-artifact-policy") };
    }
  }

  #checkVersion(server: string | null) {
    if (!server) return;
    this.serverApiVersion = server;
    if (server !== API_VERSION && !this.#warnedVersion) { this.#warnedVersion = true; this.#onVersionMismatch?.(server, API_VERSION); }
  }

  // ── Resources ─────────────────────────────────────────────────────────────
  readonly projects = {
    list: () => this.request<{ projects: Project[] }>("GET", "/projects").then((r) => r.projects),
    get: (projectId: string) => this.request<ProjectDetail>("GET", `/projects/${enc(projectId)}`),
    knowledge: (projectId: string) => this.request<unknown>("GET", `/projects/${enc(projectId)}/knowledge`),
    coverage: (projectId: string) => this.request<unknown>("GET", `/projects/${enc(projectId)}/coverage`),
    defects: (projectId: string) => this.request<{ defects: unknown[] }>("GET", `/projects/${enc(projectId)}/defects`),
  };

  readonly requirements = {
    import: (projectId: string, text: string) => this.request<{ requirement: unknown }>("POST", `/projects/${enc(projectId)}/requirements`, { body: { text } }),
  };

  readonly executions = {
    start: (projectId: string, input: StartExecutionInput = {}, o: RequestOptions = {}) =>
      this.request<{ execution: Execution }>("POST", `/projects/${enc(projectId)}/executions`, { body: input, idempotencyKey: o.idempotencyKey ?? randomUUID(), signal: o.signal }).then((r) => r.execution),
    get: (id: string) => this.request<{ execution: Execution }>("GET", `/executions/${enc(id)}`).then((r) => r.execution),
    cancel: (id: string) => this.request<{ ok: boolean; status: string }>("POST", `/executions/${enc(id)}/cancel`),
    retry: (id: string, o: RequestOptions = {}) => this.request<{ execution: Execution }>("POST", `/executions/${enc(id)}/retry`, { idempotencyKey: o.idempotencyKey ?? randomUUID() }).then((r) => r.execution),
    results: (id: string) => this.request<ExecutionResults>("GET", `/executions/${enc(id)}/results`),
    junit: (id: string) => this.request<string>("GET", `/executions/${enc(id)}/results`, { query: { format: "junit" }, raw: true }),
    evidence: (id: string) => this.request<{ artifacts: unknown[]; runs: string[] }>("GET", `/executions/${enc(id)}/evidence`),
    /** Allowlisted run evidence (screenshots, sanitized traces, videos, redacted logs). Needs scope artifacts:read. */
    artifacts: (id: string) => this.request<ArtifactList>("GET", `/executions/${enc(id)}/artifacts`),
    /** Downloads one artifact; refuses bodies larger than maxBytes (default 32 MiB). */
    downloadArtifact: (id: string, artifactId: string, o: { maxBytes?: number } = {}) => this.download(`/executions/${enc(id)}/artifacts/${enc(artifactId)}`, o.maxBytes ?? 32 * 1024 * 1024),
    events: (id: string, after?: string) => this.request<EventsPage>("GET", `/executions/${enc(id)}/events`, { query: { after } }),
    requestRepair: (id: string, testResultId: string, o: RequestOptions = {}) => this.request<{ repair: unknown }>("POST", `/executions/${enc(id)}/repairs`, { body: { testResultId }, idempotencyKey: o.idempotencyKey ?? randomUUID() }),
    /** Polls until the execution is terminal; streams new events to onEvent. Throws TimeoutError at the deadline. */
    waitForCompletion: async (id: string, o: { timeoutMs?: number; intervalMs?: number; onEvent?: (e: ExecutionEvent) => void; signal?: AbortSignal } = {}) => {
      const deadline = Date.now() + (o.timeoutMs ?? 30 * 60_000);
      let cursor: string | undefined;
      for (;;) {
        if (o.onEvent) {
          const page = await this.executions.events(id, cursor).catch(() => null);
          if (page) { for (const e of page.events) o.onEvent(e); cursor = page.cursor ?? cursor; }
        }
        const exec = await this.executions.get(id);
        if (isTerminal(exec)) return exec;
        if (o.signal?.aborted) throw new TimeoutError("Wait aborted", { code: "aborted" });
        if (Date.now() >= deadline) throw new TimeoutError(`Execution ${id} did not finish in time (last status: ${exec.status})`, { code: "wait_timeout" });
        await this.#sleep(Math.min(o.intervalMs ?? 5_000, Math.max(0, deadline - Date.now())));
      }
    },
  };

  /** Convenience matching the documented developer experience. */
  readonly tests = {
    execute: (input: { projectId: string } & StartExecutionInput, o: RequestOptions = {}) => { const { projectId, ...rest } = input; return this.executions.start(projectId, rest, o); },
    waitForResults: async (executionId: string, o: { timeoutMs?: number; intervalMs?: number } = {}) => { await this.executions.waitForCompletion(executionId, o); return this.executions.results(executionId); },
  };

  readonly analyses = {
    start: (projectId: string, input: QeRunInput, o: RequestOptions = {}) =>
      this.request<{ qeRun: Execution }>("POST", `/projects/${enc(projectId)}/analyses`, { body: input, idempotencyKey: o.idempotencyKey ?? randomUUID() }).then((r) => r.qeRun),
  };

  readonly qeRuns = {
    start: (projectId: string, input: QeRunInput, o: RequestOptions = {}) =>
      this.request<{ qeRun: Execution }>("POST", `/projects/${enc(projectId)}/qe-runs`, { body: input, idempotencyKey: o.idempotencyKey ?? randomUUID() }).then((r) => r.qeRun),
    get: (id: string) => this.request<unknown>("GET", `/qe-runs/${enc(id)}`),
    cancel: (id: string) => this.request<{ ok: boolean }>("POST", `/qe-runs/${enc(id)}/cancel`),
    pause: (id: string) => this.request<{ ok: boolean }>("POST", `/qe-runs/${enc(id)}/pause`),
    resume: (id: string) => this.request<{ ok: boolean }>("POST", `/qe-runs/${enc(id)}/resume`),
  };

  readonly webhooks = {
    list: () => this.request<{ webhooks: Array<{ id: string; url: string; events: string[]; enabled: boolean; createdAt: string }> }>("GET", "/webhooks").then((r) => r.webhooks),
    /** Returns the signing secret ONCE - store it in your secret manager. */
    create: (url: string, events?: string[]) => this.request<{ webhook: { id: string; url: string; events: string[] }; secret: string }>("POST", "/webhooks", { body: { url, ...(events ? { events } : {}) } }),
    delete: (id: string) => this.request<{ ok: boolean }>("DELETE", `/webhooks/${enc(id)}`),
    test: (id: string) => this.request<{ queued: boolean; eventId: string }>("POST", `/webhooks/${enc(id)}/test`),
    deliveries: (id: string) => this.request<{ deliveries: unknown[] }>("GET", `/webhooks/${enc(id)}/deliveries`).then((r) => r.deliveries),
  };

  readonly entitlements = { get: () => this.request<Entitlements>("GET", "/entitlements") };
  readonly licenses = { validate: (token: string, installationId?: string) => this.request<{ valid: boolean; status?: string; reason?: string }>("POST", "/licenses/validate", { body: { token, ...(installationId ? { installationId } : {}) } }) };
}

const enc = (s: string) => encodeURIComponent(s);
const backoff = (attempt: number) => Math.min(8_000, 250 * 2 ** attempt) + Math.floor(Math.random() * 100);
function anySignal(user: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return user ? AbortSignal.any([user, t]) : t;
}
