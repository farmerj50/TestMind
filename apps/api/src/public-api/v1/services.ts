// /v1 service layer: thin wrappers over EXISTING TestMind services. Work started here is
// attributed to the service principal (actorType=service, requestedBy=null - never a human) and
// admitted through the licensing gate in the SAME transaction as the work row (always enforced).
import type { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { validatedEnv } from "../../config/env.js";
import { checkTestTarget } from "../../lib/outbound-policy.js";
import { resolveOperatorQaBaseUrl } from "../../runner/operator-qa-policy.js";
import { isLikelyGitRepoUrl } from "../../lib/git-url.js";
import { admitInTx } from "../../lib/licensing/admission.js";
import { operatorJobPublishSpec } from "../../runner/queue.js";
import { buildQeJobData } from "../../routes/operatorQe.js";
import { qeContextOf } from "../../runner/qe-orchestrator.js";
import { publicArtifactReferences } from "../../lib/artifact-references.js";
import { redactForCopilot } from "../../lib/copilot/redact.js";
import type { ServicePrincipalCtx } from "../../lib/authz/principal.js";
import type { ScopedProject } from "../../lib/authz/scoped-resources.js";
import { ApiError } from "./http.js";

const requestedVia = (p: ServicePrincipalCtx) => ({ type: "service_principal", principalId: p.principalId, apiKeyId: p.apiKeyId });

/** Central test-target policy (lib/outbound-policy.ts) - the same rule the workers re-apply. */
async function checkedBaseUrl(raw: string | undefined, what = "baseUrl", opts: { tolerateUnresolved?: boolean } = {}): Promise<string | undefined> {
  if (!raw) return undefined;
  try { await checkTestTarget(raw); } catch (err: any) {
    // A configured target that does not resolve HERE cannot be reached by anything; the worker and
    // its egress proxy re-check at connect time. Every other policy violation is rejected now.
    if (opts.tolerateUnresolved && err?.unresolved) return raw;
    throw new ApiError(400, "invalid_base_url", `${what} rejected by the outbound policy: ${String(err?.message ?? err).slice(0, 200)}`);
  }
  return raw;
}

/** The target a suite execution will actually drive, resolved exactly as the worker resolves it. */
async function effectiveSuiteTarget(tx: Prisma.TransactionClient, projectId: string, body: { baseUrl?: string; environmentId?: string }) {
  const [project, env] = await Promise.all([
    tx.project.findUnique({ where: { id: projectId }, select: { repoUrl: true, sharedSteps: true } }),
    body.environmentId ? tx.environment.findFirst({ where: { id: body.environmentId, projectId }, select: { baseUrl: true } }) : null,
  ]);
  const repoUrl = project?.repoUrl?.trim() ?? "";
  return resolveOperatorQaBaseUrl({
    environmentBaseUrl: env?.baseUrl || undefined,
    contextBaseUrl: body.baseUrl,
    sharedStepsBaseUrl: typeof (project?.sharedSteps as any)?.baseUrl === "string" ? (project?.sharedSteps as any).baseUrl : undefined,
    repoUrl: !isLikelyGitRepoUrl(repoUrl) && /^https?:\/\//i.test(repoUrl) ? repoUrl : undefined,
  });
}

async function checkEnvironment(tx: Prisma.TransactionClient, projectId: string, environmentId?: string) {
  if (!environmentId) return;
  const env = await tx.environment.findFirst({ where: { id: environmentId, projectId }, select: { id: true } });
  if (!env) throw new ApiError(404, "not_found", "Environment not found in this project");
}

async function admitJob(tx: Prisma.TransactionClient, p: ServicePrincipalCtx, jobId: string) {
  const r = await admitInTx(tx, { sourceType: "operator_job", sourceId: jobId, metering: { kind: "root", actor: { type: "service", id: p.principalId }, origin: "api" }, publish: operatorJobPublishSpec(jobId) });
  if (r.blocked) {
    // Audited outside the (rolled-back) transaction by the caller.
    throw Object.assign(new ApiError(403, r.blocked.code.toLowerCase(), r.blocked.message), { entitlement: r.blocked });
  }
  return r;
}

/** Suite execution = the same Operator qa job the UI starts (context {suiteId, baseUrl, environmentId}). */
export async function createExecution(tx: Prisma.TransactionClient, p: ServicePrincipalCtx, project: ScopedProject, body: { suiteId?: string; baseUrl?: string; environmentId?: string; objective?: string }) {
  if (body.suiteId) {
    const suite = await tx.curatedSuite.findFirst({ where: { id: body.suiteId, projectId: project.id }, select: { id: true } });
    if (!suite) throw new ApiError(404, "not_found", "Suite not found in this project");
  }
  await checkEnvironment(tx, project.id, body.environmentId);
  const baseUrl = await checkedBaseUrl(body.baseUrl);
  // Fail fast on the target the worker will really use (environment/project URL), not only an explicit baseUrl.
  const effective = await effectiveSuiteTarget(tx, project.id, body);
  if (effective && effective !== baseUrl) await checkedBaseUrl(effective, "The project's configured target URL", { tolerateUnresolved: true });
  const job = await tx.operatorJob.create({
    data: {
      projectId: project.id, type: "qa", requestedBy: null, actorType: "service", actorId: p.principalId,
      objective: body.objective?.slice(0, 500) ?? `API execution${body.suiteId ? ` of suite ${body.suiteId}` : ""}`,
      environmentId: body.environmentId ?? null,
      contextJson: { ...(body.environmentId ? { environmentId: body.environmentId } : {}), ...(baseUrl ? { baseUrl } : {}), ...(body.suiteId ? { suiteId: body.suiteId } : {}), requestedVia: requestedVia(p) },
    },
  });
  await admitJob(tx, p, job.id);
  return job;
}

/** Autonomous QE run (analysis = planReview: discovery + plan, held before generation). */
export async function createQeRunForService(tx: Prisma.TransactionClient, p: ServicePrincipalCtx, project: ScopedProject, body: { inputKind: "app_url" | "page" | "user_story"; input: string; baseUrl?: string; environmentId?: string; maxPages?: number }, opts: { planReview: boolean }) {
  // Existing kill switch stays authoritative for machine callers too.
  if (!validatedEnv.TM_AUTONOMOUS_QA_ENABLED) throw new ApiError(409, "autonomous_qa_disabled", "Autonomous QA is not enabled on this server");
  const baseUrl = await checkedBaseUrl(body.inputKind === "user_story" ? body.baseUrl : body.input);
  if (!baseUrl) throw new ApiError(400, "invalid_request", "A user story run requires baseUrl");
  await checkEnvironment(tx, project.id, body.environmentId);
  const job = await tx.operatorJob.create({
    data: {
      ...buildQeJobData({ projectId: project.id, inputKind: body.inputKind, input: body.input, baseUrl, environmentId: body.environmentId, planReview: opts.planReview, maxPages: body.maxPages, requestedVia: requestedVia(p) }),
      requestedBy: null, actorType: "service", actorId: p.principalId,
    },
  });
  await admitJob(tx, p, job.id);
  return job;
}

/** Retry = a NEW root execution with the same configuration (counts as new work). */
export async function retryExecution(tx: Prisma.TransactionClient, p: ServicePrincipalCtx, original: { id: string; projectId: string; type: string; objective: string | null; environmentId: string | null; contextJson: unknown }) {
  const ctx = (original.contextJson ?? {}) as Record<string, unknown>;
  const { _rollup, _qeCheckpoint, _qeHold, requestedVia: _rv, ...carry } = ctx as Record<string, unknown>;
  const job = await tx.operatorJob.create({
    data: {
      projectId: original.projectId, type: original.type as any, requestedBy: null, actorType: "service", actorId: p.principalId,
      objective: original.objective, environmentId: original.environmentId,
      contextJson: { ...carry, retryOf: original.id, requestedVia: requestedVia(p) } as Prisma.InputJsonValue,
    },
  });
  await admitJob(tx, p, job.id);
  return job;
}

// ── Lifecycle vs test outcome ────────────────────────────────────────────────
// `status` is the raw job state (kept for compatibility). `lifecycle` says whether the EXECUTION
// finished; `outcome` says what the TESTS did. A completed execution with failing tests is
// lifecycle=completed + outcome.result=failed; an execution that never produced results because
// something other than a test broke is outcome.result=error with infrastructureError set.
export type Lifecycle = "queued" | "running" | "waiting" | "paused" | "completed" | "blocked" | "failed" | "canceled";
/**
 * "blocked" is two different things: a job waiting on an approval (no finishedAt - still live) and
 * an autonomous QE run that FINISHED in a state needing human action (finishedAt set - terminal).
 */
export function lifecycleOf(status: string, finishedAt?: Date | null): Lifecycle {
  switch (status) {
    case "queued": return "queued";
    case "running": return "running";
    case "blocked": return finishedAt ? "blocked" : "waiting";
    case "paused": return "paused";
    case "succeeded": case "partial": case "unverified": return "completed";
    case "canceled": return "canceled";
    default: return "failed";
  }
}
export type OutcomeResult = "pending" | "passed" | "failed" | "no_tests" | "not_run" | "error";
export type ExecutionOutcome = { result: OutcomeResult; total: number; passed: number; failed: number; skipped: number; errors: number; complete: boolean; infrastructureError: string | null };
type RunFacts = { id: string; status: string; error: string | null; resultCount: number };

/** Pure derivation (unit-tested): counts come only from persisted TestResults. */
export function deriveOutcome(job: { status: string; error: string | null; finishedAt?: Date | null }, runs: RunFacts[], counts: { passed: number; failed: number; skipped: number; errors: number }): ExecutionOutcome {
  const lifecycle = lifecycleOf(job.status, job.finishedAt);
  const total = counts.passed + counts.failed + counts.skipped + counts.errors;
  const base = { total, ...counts };
  if (["queued", "running", "waiting", "paused"].includes(lifecycle)) return { result: "pending", ...base, complete: false, infrastructureError: null };
  // A run that FAILED without a single persisted result never executed its tests (setup, browser,
  // policy or worker failure) - an infrastructure error, never a test failure.
  const brokenRuns = runs.filter((r) => r.status === "failed" && r.resultCount === 0);
  const unfinishedRuns = runs.filter((r) => r.status === "queued" || r.status === "running");
  const infra = lifecycle === "failed" ? (job.error ?? "Execution failed") : brokenRuns.length ? (brokenRuns[0].error ?? "A test run failed before producing results") : null;
  const infrastructureError = infra ? String(infra).slice(0, 500) : null;
  let result: OutcomeResult;
  if (total > 0) result = counts.failed + counts.errors > 0 ? "failed" : counts.passed > 0 ? "passed" : "no_tests";
  else if (lifecycle === "canceled" || lifecycle === "blocked") result = "not_run";
  else if (infrastructureError) result = "error";
  else result = "no_tests";
  return { result, ...base, complete: lifecycle === "completed" && !brokenRuns.length && !unfinishedRuns.length, infrastructureError };
}

type ResultsDb = Pick<typeof prisma, "testRun" | "testResult">;

export async function executionOutcome(job: { id: string; status: string; error: string | null; finishedAt?: Date | null }, runIds: string[], projectId: string, db: ResultsDb = prisma): Promise<ExecutionOutcome> {
  const runs = runIds.length ? await db.testRun.findMany({ where: { id: { in: runIds }, projectId }, select: { id: true, status: true, error: true, _count: { select: { results: true } } } }) : [];
  // Counts are over each test's FINAL result, not every attempt (autonomous QE re-runs tests while
  // verifying repairs; summing attempts would inflate totals and failures).
  const latest = (await latestResults(runIds, projectId, db)).results;
  const c = (s: string) => latest.filter((r) => r.status === s).length;
  return redactForCopilot(deriveOutcome(job, runs.map((r) => ({ id: r.id, status: r.status, error: r.error, resultCount: r._count.results })), { passed: c("passed"), failed: c("failed"), skipped: c("skipped"), errors: c("error") })) as ExecutionOutcome;
}

/**
 * One result per test case: the one from the most recent run (then the most recent result), with the
 * number of attempts. A single-run suite execution is unchanged; a QE run reports its final state.
 */
export async function latestResults(runIds: string[], projectId: string, db: ResultsDb = prisma) {
  if (!runIds.length) return { runs: [], results: [] as Array<{ id: string; runId: string; testCaseId: string; title: string; status: string; durationMs: number | null; message: string | null; attempts: number }> };
  const runs = await db.testRun.findMany({ where: { id: { in: runIds }, projectId }, select: { id: true, status: true, summary: true, error: true, createdAt: true, startedAt: true, finishedAt: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  type ResultRow = { id: string; runId: string; status: string; durationMs: number | null; message: string | null; createdAt: Date; testCase: { id: string; title: string } };
  const rows: ResultRow[] = [];
  const pageSize = 1000;
  let cursor: string | undefined;
  for (;;) {
    const page = await db.testResult.findMany({
      where: { runId: { in: runIds }, run: { projectId } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: pageSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, runId: true, status: true, durationMs: true, message: true, createdAt: true, testCase: { select: { id: true, title: true } } },
    });
    rows.push(...page);
    if (page.length < pageSize) break;
    cursor = page[page.length - 1]!.id;
  }
  const runOrder = new Map(runs.map((r, i) => [r.id, i]));
  const byCase = new Map<string, { row: (typeof rows)[number]; attempts: number }>();
  for (const row of rows) {
    const prev = byCase.get(row.testCase.id);
    const newer = !prev || (runOrder.get(row.runId) ?? -1) > (runOrder.get(prev.row.runId) ?? -1) || ((runOrder.get(row.runId) ?? -1) === (runOrder.get(prev.row.runId) ?? -1) && row.createdAt >= prev.row.createdAt);
    byCase.set(row.testCase.id, { row: newer ? row : prev!.row, attempts: (prev?.attempts ?? 0) + 1 });
  }
  const results = [...byCase.values()].map(({ row: r, attempts }) => ({ id: r.id, runId: r.runId, testCaseId: r.testCase.id, title: r.testCase.title, status: r.status as string, durationMs: r.durationMs, message: r.message ? r.message.slice(0, 4000) : null, attempts }));
  return { runs, results };
}

export function executionView(job: { id: string; projectId: string; type: string; status: string; objective: string | null; error: string | null; createdAt: Date; startedAt: Date | null; finishedAt: Date | null; contextJson: unknown; actorType?: string | null }, outcome?: ExecutionOutcome) {
  const ctx = (job.contextJson ?? {}) as Record<string, any>;
  return redactForCopilot({
    id: job.id, projectId: job.projectId, kind: qeContextOf(job.contextJson) ? "autonomous_qe" : `operator_${job.type}`,
    status: job.status, lifecycle: lifecycleOf(job.status, job.finishedAt), ...(outcome ? { outcome } : {}),
    objective: job.objective, error: job.error ? job.error.slice(0, 2000) : null,
    suiteId: ctx.suiteId ?? null, baseUrl: ctx.baseUrl ?? ctx.qe?.baseUrl ?? null, retryOf: ctx.retryOf ?? null,
    startedBy: job.actorType === "service" ? "service_principal" : "user",
    createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
  });
}

export async function resultsForRuns(runIds: string[], projectId: string, db: ResultsDb = prisma) {
  if (!runIds.length) return { runs: [], results: [] };
  const { runs, results } = await latestResults(runIds, projectId, db);
  return redactForCopilot({
    runs: runs.map((r) => ({ id: r.id, status: r.status, error: r.error?.slice(0, 1000) ?? null, createdAt: r.createdAt, startedAt: r.startedAt, finishedAt: r.finishedAt, summary: safeJson(r.summary) })),
    results,
  });
}

function safeJson(s: string | null) { try { return s ? JSON.parse(s) : null; } catch { return null; } }

const xml = (s: unknown) => String(s ?? "").replace(/[<>&'"\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c] ?? ""));
export function toJUnit(executionId: string, data: { results: Array<{ title: string; status: string; durationMs: number | null; message: string | null; runId: string }> }) {
  const r = data.results;
  const failures = r.filter((x) => x.status === "failed").length;
  const errors = r.filter((x) => x.status === "error").length;
  const skipped = r.filter((x) => x.status === "skipped").length;
  const time = (ms: number | null) => ((ms ?? 0) / 1000).toFixed(3);
  const cases = r.map((x) => `    <testcase name="${xml(x.title)}" classname="testmind.${xml(x.runId)}" time="${time(x.durationMs)}">${x.status === "failed" ? `<failure message="${xml((x.message ?? "").split("\n")[0].slice(0, 500))}">${xml(x.message)}</failure>` : x.status === "error" ? `<error message="${xml((x.message ?? "").split("\n")[0].slice(0, 500))}">${xml(x.message)}</error>` : x.status === "skipped" ? "<skipped/>" : ""}</testcase>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="testmind" tests="${r.length}" failures="${failures}" errors="${errors}" skipped="${skipped}">\n  <testsuite name="execution ${xml(executionId)}" tests="${r.length}" failures="${failures}" errors="${errors}" skipped="${skipped}">\n${cases.join("\n")}\n  </testsuite>\n</testsuites>\n`;
}

export async function evidenceFor(jobId: string, runIds: string[]) {
  const artifacts = await prisma.operatorArtifact.findMany({ where: { jobId }, orderBy: { createdAt: "asc" }, take: 500, select: { id: true, type: true, testRunId: true, metaJson: true, createdAt: true } });
  return redactForCopilot({
    artifacts: artifacts.map((a) => ({ id: a.id, type: a.type, testRunId: a.testRunId, createdAt: a.createdAt, stage: (a.metaJson as any)?.stage ?? null, kind: (a.metaJson as any)?.kind ?? null, downloadable: !!a.testRunId && !["spec", "execution_result", "report", "plan"].includes(a.type) })),
    runs: runIds,
  });
}

/** Execution events derived from persisted state (stages, tasks, runs), newest after the cursor. */
export async function eventsFor(jobId: string, projectId: string, after?: Date) {
  const [job, tasks] = await Promise.all([
    prisma.operatorJob.findUnique({ where: { id: jobId }, select: { status: true, createdAt: true, startedAt: true, finishedAt: true } }),
    prisma.operatorTask.findMany({ where: { jobId }, select: { id: true, type: true, stageKey: true, status: true, outcome: true, startedAt: true, finishedAt: true, testRunId: true } }),
  ]);
  const ev: Array<{ at: Date; type: string; data: Record<string, unknown> }> = [];
  if (job) {
    ev.push({ at: job.createdAt, type: "execution.queued", data: {} });
    if (job.startedAt) ev.push({ at: job.startedAt, type: "execution.started", data: {} });
    if (job.finishedAt) ev.push({ at: job.finishedAt, type: `execution.${job.status}`, data: { status: job.status, lifecycle: lifecycleOf(job.status, job.finishedAt) } });
  }
  for (const t of tasks) {
    const name = t.type === "stage" ? `stage.${t.stageKey}` : `task.${t.type}`;
    if (t.startedAt) ev.push({ at: t.startedAt, type: `${name}.started`, data: { taskId: t.id, testRunId: t.testRunId } });
    if (t.finishedAt) ev.push({ at: t.finishedAt, type: `${name}.finished`, data: { taskId: t.id, status: t.status, outcome: t.outcome, testRunId: t.testRunId } });
  }
  const runIds = [...new Set(tasks.map((t) => t.testRunId).filter((x): x is string => !!x))];
  if (runIds.length) {
    for (const r of await prisma.testRun.findMany({ where: { id: { in: runIds }, projectId }, select: { id: true, status: true, startedAt: true, finishedAt: true } })) {
      if (r.startedAt) ev.push({ at: r.startedAt, type: "test_run.started", data: { testRunId: r.id } });
      if (r.finishedAt) ev.push({ at: r.finishedAt, type: "test_run.finished", data: { testRunId: r.id, status: r.status } });
    }
  }
  const list = ev.filter((e) => !after || e.at > after).sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, 500);
  return { events: list.map((e) => ({ at: e.at.toISOString(), type: e.type, ...e.data })), cursor: list.length ? list[list.length - 1].at.toISOString() : after?.toISOString() ?? null };
}
