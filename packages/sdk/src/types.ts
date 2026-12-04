// Types mirror apps/api/openapi/v1.json (API version 2026-12-01).

export const API_VERSION = "2026-12-01";

export type ExecutionStatus = "queued" | "running" | "blocked" | "succeeded" | "failed" | "canceled" | "paused" | "partial" | "unverified";
export const TERMINAL_STATUSES: readonly ExecutionStatus[] = ["succeeded", "failed", "canceled", "partial", "unverified"];

/** Whether the EXECUTION finished (status is the raw job state, kept for compatibility). */
export type ExecutionLifecycle = "queued" | "running" | "waiting" | "paused" | "completed" | "blocked" | "failed" | "canceled";
/** Lifecycles after which an execution never changes again ("blocked" = finished, needs human action). */
export const TERMINAL_LIFECYCLES: readonly ExecutionLifecycle[] = ["completed", "blocked", "failed", "canceled"];
/** Terminal check that understands both the lifecycle (current servers) and the raw status (older servers). */
export const isTerminal = (e: { status: string; lifecycle?: string }) =>
  e.lifecycle ? (TERMINAL_LIFECYCLES as readonly string[]).includes(e.lifecycle) : (TERMINAL_STATUSES as readonly string[]).includes(e.status);
/**
 * What the TESTS did, independent of the lifecycle. `error` means no results were produced because
 * something other than a test failed (see infrastructureError) - never a test failure.
 */
export type ExecutionOutcome = {
  result: "pending" | "passed" | "failed" | "no_tests" | "not_run" | "error";
  total: number; passed: number; failed: number; skipped: number; errors: number;
  complete: boolean;
  infrastructureError: string | null;
};

export type Execution = {
  id: string;
  projectId: string;
  kind: string;
  status: ExecutionStatus;
  lifecycle?: ExecutionLifecycle;
  /** Present on executions.get(), results() and terminal webhook events. */
  outcome?: ExecutionOutcome;
  objective: string | null;
  error: string | null;
  suiteId: string | null;
  baseUrl: string | null;
  retryOf: string | null;
  startedBy: "service_principal" | "user";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type TestResultStatus = "passed" | "failed" | "skipped" | "error";
export type TestResult = { id: string; runId: string; testCaseId: string; title: string; status: TestResultStatus; durationMs: number | null; message: string | null };
export type TestRunSummary = { id: string; status: string; error: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null; summary: unknown };
export type ExecutionResults = { execution: Execution; runs: TestRunSummary[]; results: TestResult[] };

export type ArtifactKind = "screenshot" | "trace" | "video" | "log";
export type Artifact = { id: string; runId: string; kind: ArtifactKind; name: string; sizeBytes: number; contentType: string; downloadable: boolean };
export type ArtifactList = { artifacts: Artifact[]; truncated: boolean; limits: Record<ArtifactKind, number> };
export type DownloadedArtifact = { data: Uint8Array; contentType: string; filename: string; kind: string; policy: string | null };

export type ExecutionEvent = { at: string; type: string; [k: string]: unknown };
export type EventsPage = { events: ExecutionEvent[]; cursor: string | null };

export type Project = { id: string; name: string; createdAt?: string };
export type ProjectDetail = { project: { id: string; name: string }; suites: Array<{ id: string; name: string }>; environments: Array<{ id: string; name: string }> };

export type StartExecutionInput = { suiteId?: string; baseUrl?: string; environmentId?: string; objective?: string };
export type QeRunInput = { inputKind: "app_url" | "page" | "user_story"; input: string; baseUrl?: string; environmentId?: string; maxPages?: number };

export type Entitlements = { edition: string | null; state: string; features: string[]; limits: Record<string, number | null>; warnings: string[] };

export type RequestOptions = {
  /** Reused across this call's retries, so a retried POST can never create duplicate work. Generated if omitted. */
  idempotencyKey?: string;
  signal?: AbortSignal;
};
