#!/usr/bin/env node
// testmind - CI/CD command line for the TestMind integration API.
//
//   testmind run --project <id> [--suite <id>] [--env <id>] [--base-url <url>] [--qe <app-url>]
//                [--gate "passRate>=95,failed<=0"] [--timeout 30m] [--poll 5s]
//                [--junit <file>] [--json <file>] [--artifacts-dir <dir>] [--idempotency-key <k>]
//                [--no-cancel-on-timeout] [--api-url <url>] [--api-key-env <NAME>] [--quiet]
//   testmind results <executionId> [--gate ...] [--junit <file>] [--json <file>]
//   testmind cancel <executionId>
//   testmind entitlements
//   testmind version
//
// Secrets are read ONLY from the environment (default TESTMIND_API_KEY) and are never printed.
//
// Exit codes: 0 gates passed | 1 gates failed | 2 usage/config error | 3 auth, permission,
//             entitlement or not-found | 4 timeout (execution canceled unless --no-cancel-on-timeout)
//             | 5 execution canceled | 6 infrastructure / server / network error
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { TestMindClient } from "./client.js";
import { AuthenticationError, EntitlementError, NotFoundError, PermissionError, TestMindError, TimeoutError, ValidationError } from "./errors.js";
import { DEFAULT_GATES, evaluateGates, parseGates, type Gate, type GateReport } from "./gates.js";
import { isTerminal, type Execution, type ExecutionResults } from "./types.js";

export const EXIT = { OK: 0, GATE_FAILED: 1, USAGE: 2, AUTH: 3, TIMEOUT: 4, CANCELED: 5, INFRA: 6 } as const;
const VERSION = "0.1.0";

class UsageError extends Error {}
type Io = { out: (s: string) => void; err: (s: string) => void; env: NodeJS.ProcessEnv; onSignal?: (fn: () => void) => () => void };

const BOOL_FLAGS = new Set(["no-cancel-on-timeout", "quiet", "help"]);
function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (k === "api-key" || k === "token") throw new UsageError("Pass the API key through an environment variable (TESTMIND_API_KEY or --api-key-env NAME), never on the command line");
    if (BOOL_FLAGS.has(k)) { flags[k] = true; continue; }
    const v = inline ?? argv[++i];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`--${k} requires a value`);
    flags[k] = v;
  }
  return { pos, flags };
}
const str = (f: Record<string, string | true>, k: string) => (typeof f[k] === "string" ? (f[k] as string) : undefined);

export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s.trim());
  if (!m) throw new UsageError(`Invalid duration "${s}" (use e.g. 90s, 30m, 1h)`);
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? "s") as "ms"]);
}

/** Stable per CI attempt, so re-running the same CI step never starts duplicate work. */
export function ciIdempotencyKey(env: NodeJS.ProcessEnv, scope: string): string | undefined {
  const build = env.GITHUB_RUN_ID ? `gh-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? 1}-${env.GITHUB_JOB ?? ""}`
    : env.CI_JOB_ID ? `gl-${env.CI_PIPELINE_ID ?? ""}-${env.CI_JOB_ID}`
    : env.BUILD_TAG ? `jk-${env.BUILD_TAG}`
    : env.BUILD_BUILDID ? `az-${env.BUILD_BUILDID}-${env.SYSTEM_JOBATTEMPT ?? 1}-${env.SYSTEM_JOBID ?? ""}`
    : undefined;
  return build ? `ci-${createHash("sha256").update(`${build}|${scope}`).digest("hex").slice(0, 40)}` : undefined;
}

function writeFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, content);
}

function summary(exec: Execution, report: GateReport | null) {
  const lines = [`Execution ${exec.id}: ${exec.status}${exec.lifecycle ? ` (lifecycle ${exec.lifecycle})` : ""}`];
  const o = exec.outcome;
  if (o) {
    lines.push(`Test outcome: ${o.result} - ${o.total} total, ${o.passed} passed, ${o.failed} failed, ${o.errors} errors, ${o.skipped} skipped${o.complete ? "" : " (incomplete)"}`);
    if (o.infrastructureError) lines.push(`Infrastructure error: ${o.infrastructureError}`);
  }
  if (report) {
    const m = report.metrics;
    lines.push(`Tests: ${m.total} total, ${m.passed} passed, ${m.failed} failed, ${m.errors} errors, ${m.skipped} skipped (pass rate ${m.passRate}%)`);
    for (const c of report.checks) lines.push(`  ${c.passed ? "PASS" : "FAIL"}  ${c.expr}  (actual ${c.actual})`);
    lines.push(`Quality gate: ${report.passed ? "PASSED" : "FAILED"}`);
  }
  return lines.join("\n");
}

async function writeReports(client: TestMindClient, exec: Execution, results: ExecutionResults | null, report: GateReport | null, flags: Record<string, string | true>) {
  const json = str(flags, "json"), junit = str(flags, "junit"), dir = str(flags, "artifacts-dir");
  if (json) writeFile(json, JSON.stringify({ execution: exec, gate: report, results: results?.results ?? [], runs: results?.runs ?? [] }, null, 2));
  if (junit) writeFile(junit, await client.executions.junit(exec.id));
  if (dir) {
    writeFile(path.join(dir, "evidence.json"), JSON.stringify(await client.executions.evidence(exec.id), null, 2));
    await downloadArtifacts(client, exec, dir);
  }
}

/** Best effort: needs scope artifacts:read; a missing scope or a blocked artifact never fails the build. */
async function downloadArtifacts(client: TestMindClient, exec: Execution, dir: string) {
  let list;
  try { list = await client.executions.artifacts(exec.id); }
  catch (e: any) { writeFile(path.join(dir, "artifacts.json"), JSON.stringify({ unavailable: e?.code ?? "error", message: e?.message ?? String(e) }, null, 2)); return; }
  const saved: Array<Record<string, unknown>> = [];
  const clean = (p: string) => p.replace(/[^A-Za-z0-9._-]/g, "_");
  for (const a of list.artifacts) {
    if (!a.downloadable) { saved.push({ ...a, saved: null, skipped: "over limit" }); continue; }
    try {
      const d = await client.executions.downloadArtifact(exec.id, a.id, { maxBytes: list.limits[a.kind] });
      // Server-chosen names are re-sanitized and confined to <dir>/artifacts/<runId>/.
      const parts = a.name.split("/").map(clean).filter((p) => p && p !== "." && p !== "..");
      const rel = path.join("artifacts", clean(a.runId), ...parts);
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), d.data);
      saved.push({ ...a, saved: rel.split(path.sep).join("/"), policy: d.policy });
    } catch (e: any) { saved.push({ ...a, saved: null, skipped: e?.code ?? "error" }); }
  }
  writeFile(path.join(dir, "artifacts.json"), JSON.stringify({ artifacts: saved, truncated: list.truncated }, null, 2));
}

function exitForError(e: unknown, io: Io): number {
  if (e instanceof UsageError) { io.err(`usage: ${e.message}`); return EXIT.USAGE; }
  if (e instanceof ValidationError) { io.err(`error: ${e.message} [${e.code}]`); return EXIT.USAGE; }
  if (e instanceof AuthenticationError || e instanceof PermissionError || e instanceof EntitlementError || e instanceof NotFoundError) { io.err(`error: ${e.message} [${e.code}]${e.requestId ? ` (request ${e.requestId})` : ""}`); return EXIT.AUTH; }
  if (e instanceof TestMindError && e.code === "missing_api_key") { io.err(`error: ${e.message}`); return EXIT.USAGE; }
  io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
  return EXIT.INFRA;
}

export async function main(argv: string[], io: Io, opts: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<number> {
  try {
    const { pos, flags } = parseArgs(argv);
    const cmd = pos[0];
    if (!cmd || flags.help || cmd === "help") { io.out(USAGE); return cmd ? EXIT.OK : EXIT.USAGE; }
    if (cmd === "version") { io.out(`testmind ${VERSION} (API 2026-12-01)`); return EXIT.OK; }
    let gates: Gate[];
    try { gates = parseGates(str(flags, "gate") ?? DEFAULT_GATES); } catch (e: any) { throw new UsageError(e.message); }
    const keyEnv = str(flags, "api-key-env") ?? "TESTMIND_API_KEY";
    const client = new TestMindClient({ apiKey: io.env[keyEnv] ?? "", baseUrl: str(flags, "api-url") ?? io.env.TESTMIND_API_URL, fetch: opts.fetch, sleep: opts.sleep, onVersionMismatch: (s, c) => io.err(`warning: server API version ${s} differs from client ${c}`) });
    const say = (s: string) => { if (!flags.quiet) io.out(s); };

    if (cmd === "entitlements") { io.out(JSON.stringify(await client.entitlements.get(), null, 2)); return EXIT.OK; }
    if (cmd === "cancel") {
      if (!pos[1]) throw new UsageError("cancel <executionId>");
      await client.executions.cancel(pos[1]);
      say(`Canceled ${pos[1]}`);
      return EXIT.OK;
    }

    let exec: Execution;
    if (cmd === "results") {
      if (!pos[1]) throw new UsageError("results <executionId>");
      exec = await client.executions.get(pos[1]);
    } else if (cmd === "run") {
      const project = str(flags, "project");
      if (!project) throw new UsageError("run requires --project <id>");
      const timeoutMs = parseDuration(str(flags, "timeout") ?? "30m");
      const intervalMs = parseDuration(str(flags, "poll") ?? "5s");
      const qe = str(flags, "qe");
      const input = { suiteId: str(flags, "suite"), baseUrl: str(flags, "base-url"), environmentId: str(flags, "env") };
      const scope = JSON.stringify({ project, qe, ...input });
      const idempotencyKey = str(flags, "idempotency-key") ?? ciIdempotencyKey(io.env, scope);
      exec = qe
        ? await client.qeRuns.start(project, { inputKind: "app_url", input: qe, environmentId: input.environmentId }, { idempotencyKey })
        : await client.executions.start(project, input, { idempotencyKey });
      say(`Started ${exec.kind} ${exec.id} (status ${exec.status})`);
      // CI cancellation (SIGINT/SIGTERM) cancels the remote execution too.
      let interrupted = false;
      const detach = io.onSignal?.(() => { interrupted = true; client.executions.cancel(exec.id).catch(() => {}); });
      try {
        exec = await client.executions.waitForCompletion(exec.id, { timeoutMs, intervalMs, onEvent: (e) => say(`  ${e.at}  ${e.type}`) });
      } catch (e) {
        if (e instanceof TimeoutError) {
          if (!flags["no-cancel-on-timeout"]) { await client.executions.cancel(exec.id).catch(() => {}); io.err(`error: execution ${exec.id} timed out after ${timeoutMs} ms and was canceled`); }
          else io.err(`error: execution ${exec.id} timed out after ${timeoutMs} ms (left running)`);
          return EXIT.TIMEOUT;
        }
        throw e;
      } finally { detach?.(); }
      if (interrupted) return EXIT.CANCELED;
    } else {
      throw new UsageError(`unknown command "${cmd}"`);
    }

    if (exec.status === "canceled") {
      await writeReports(client, exec, null, null, flags).catch(() => {});
      io.err(`Execution ${exec.id} was canceled`);
      return EXIT.CANCELED;
    }
    if (!isTerminal(exec)) {
      io.err(`Execution ${exec.id} is not finished (status ${exec.status})`);
      return EXIT.USAGE;
    }
    const results = await client.executions.results(exec.id);
    // No test results because something other than a test broke: infrastructure/setup failure, not a
    // gate decision. Servers that report `outcome` say so explicitly; older ones are inferred.
    const outcome = results.execution?.outcome ?? exec.outcome;
    if (outcome) exec = { ...exec, outcome };
    if (outcome ? outcome.result === "error" : exec.status === "failed" && results.results.length === 0) {
      await writeReports(client, exec, results, null, flags).catch(() => {});
      io.err(`Execution ${exec.id} produced no test results (infrastructure error): ${outcome?.infrastructureError ?? exec.error ?? "unknown error"}`);
      return EXIT.INFRA;
    }
    const report = evaluateGates(results, gates);
    await writeReports(client, exec, results, report, flags);
    say(summary(exec, report));
    return report.passed ? EXIT.OK : EXIT.GATE_FAILED;
  } catch (e) {
    return exitForError(e, io);
  }
}

const USAGE = `testmind ${VERSION}
Commands:
  run --project <id> [--suite <id>] [--env <id>] [--base-url <url>] [--qe <app-url>]
      [--gate "passRate>=95,failed<=0"] [--timeout 30m] [--poll 5s]
      [--junit <file>] [--json <file>] [--artifacts-dir <dir>] [--idempotency-key <key>]
      [--no-cancel-on-timeout] [--api-url <url>] [--api-key-env <NAME>] [--quiet]
  results <executionId> [--gate ...] [--junit <file>] [--json <file>]
  cancel <executionId>
  entitlements
  version
Environment: TESTMIND_API_KEY (required), TESTMIND_API_URL.
Gate metrics: total, passed, failed, errors, skipped, passRate. Default gate: ${DEFAULT_GATES}
Exit codes: 0 passed, 1 gate failed, 2 usage, 3 auth/permission/entitlement, 4 timeout, 5 canceled, 6 infrastructure.`;

// Executed directly (bin), not when imported by tests.
const invoked = process.argv[1] && /cli\.(js|ts)$/.test(process.argv[1]);
if (invoked) {
  const io: Io = {
    out: (s) => process.stdout.write(s + "\n"),
    err: (s) => process.stderr.write(s + "\n"),
    env: process.env,
    onSignal: (fn) => { process.once("SIGINT", fn); process.once("SIGTERM", fn); return () => { process.off("SIGINT", fn); process.off("SIGTERM", fn); }; },
  };
  main(process.argv.slice(2), io).then((code) => { process.exitCode = code; });
}
