// apps/api/src/runner/queue.ts
//
// THE ONLY place BullMQ queues are constructed and written to (a static test enforces this).
// Every work-starting publication goes through the licensing admission gate
// (lib/licensing/admission.ts) with EXPLICIT attribution: callers must say whether the work is a
// new root, a child of an admitted root, or a resume of the same admitted source. Infrastructure
// publications that start no billable work (allure post-processing of an existing run, schedule
// registration) are classified explicitly below.
import { Queue } from 'bullmq';
import { createQueueRedisConnection } from './redis.js';
import { admitAndPublish, type Metering, type Publisher, type PublishSpec } from '../lib/licensing/admission.js';
export type { Metering } from '../lib/licensing/admission.js';

// What the worker expects to receive:
export type RunPayload = {
  workflowRunId?: string;
  projectId: string;
  adapterId?: string;
  mode?: "regular" | "ai";
  genDir?: string;
  browser?: 'chromium' | 'firefox' | 'webkit' | 'all';
  tags?: { include?: string[]; exclude?: string[] };
  retries?: number;
  headed?: boolean;
  livePreview?: boolean;
  envName?: string;
  trace?: 'on' | 'off' | 'retain-on-failure' | 'on-first-retry';
  grep?: string;
  /** Exclude tests whose title matches (Playwright --grep-invert). */
  grepInvert?: string;
  /** B4: approved test credentials BY REFERENCE (ProjectSecret keys only - never values). */
  credentialRef?: { emailKey: string; passwordKey: string; loginPath?: string };
  file?: string;
  suiteId?: string;
  baseUrl?: string;
  localRepoRoot?: string;
  timeoutMs?: number;
  /** "test_target": the worker re-checks the target and forces browser egress through the policy proxy. */
  targetPolicy?: "test_target";
};

export type SelfHealPayload = {
  runId: string;
  testResultId: string;
  testCaseId: string;
  attemptId: string;
  projectId: string;
  adapterId?: string;
  totalFailed: number;
  testTitle?: string | null;
  headed?: boolean;
  baseUrl?: string;
  skipAutoRerun?: boolean;
};

export type SecurityScanPayload = {
  jobId: string;
  projectId: string;
  baseUrl: string;
  allowedHosts: string[];
  allowedPorts: number[];
  maxDurationMinutes: number;
  enableActive: boolean;
  environment?: string;
  scanDepth?: "baseline" | "standard" | "deep";
  safeMode?: boolean;
  sourceMode?: "auto" | "url_only" | "code_assisted";
  sourceRoot?: string;
  authProfiles?: Array<Record<string, any>>;
  apiFixtures?: Array<Record<string, any>>;
  expectedControls?: string[];
  owaspCategories?: string[];
  complianceFrameworks?: string[];
  openSourceToolIds?: string[];
  apiSpecId?: string;
  authSessionId?: string;
  mobileConfigId?: string;
  // Set to true only by operator-worker.ts's autonomous approval flow, immediately after
  // confirming an OperatorApproval row has status "approved" for this scan. Every other
  // caller (security.ts, ci.ts, mobile.ts) omits this - security-worker.ts's defense-in-depth
  // backstop uses its absence to know a prod-active scan hasn't gone through human approval.
  approvalGranted?: boolean;
};

function createQueue<T = any>(name: string) {
  return new Queue<T>(name, { connection: createQueueRedisConnection(name) });
}

export const runQueue = createQueue('test-runs');
export const healingQueue = createQueue('self-heal');
export const securityQueue = createQueue<SecurityScanPayload>('security-scan');
export const allureQueue = createQueue('allure-generate');
export const operatorQueue = createQueue<OperatorJobPayload>('operator-jobs');

export type ScheduleTriggerPayload = { scheduleId: string; projectId: string };
export const scheduleQueue = createQueue<ScheduleTriggerPayload>('schedule-trigger');
export const agentQueue = createQueue('agent-sessions');

export type SecurityResumeCtx = {
  baseUrl: string;
  allowedHosts: string[];
  allowedPorts: number[];
  maxDurationMinutes: number;
  enableActive: boolean;
  environment?: string;
  scanDepth?: "baseline" | "standard" | "deep";
  safeMode?: boolean;
  sourceMode?: "auto" | "url_only" | "code_assisted";
  sourceRoot?: string;
  authProfiles?: Array<Record<string, any>>;
  apiFixtures?: Array<Record<string, any>>;
  expectedControls?: string[];
  owaspCategories?: string[];
  complianceFrameworks?: string[];
  openSourceToolIds?: string[];
};

/** Checkpoint stored in BullMQ job data so a re-queued job can resume without re-running from scratch. */
export type ResumePhase =
  | { kind: 'workflow_graph' }
  | { kind: 'wait_run'; runId: string; taskId: string; deadline: number }
  | { kind: 'approval_security'; approvalId: string; taskId: string; deadline: number; securityCtx: SecurityResumeCtx }
  | { kind: 'wait_scan'; scanId: string; taskId: string; deadline: number }
  | { kind: 'wait_repairs'; remaining: string[]; taskMap: Record<string, string>; deadline: number }
  | { kind: 'autonomous_qa'; state: Record<string, any> }
  | { kind: 'dev_agent_iterate'; devAgentRunId: string };

export type OperatorJobPayload = {
  operatorJobId: string;
  resumePhase?: ResumePhase;
};

// -- Gate plumbing --------------------------------------------------------------

const QUEUES: Record<string, Queue> = {
  'operator-jobs': operatorQueue as Queue,
  'test-runs': runQueue,
  'self-heal': healingQueue,
  'security-scan': securityQueue as Queue,
  'agent-sessions': agentQueue,
};

/** Publishes outbox specs to BullMQ. Every spec carries a deterministic jobId, so republishing is idempotent. */
export const queuePublisher: Publisher = {
  async publish(spec: PublishSpec) {
    const q = QUEUES[spec.queue];
    if (!q) throw new Error(`Unknown queue ${spec.queue}`);
    await q.add(spec.name, spec.data as any, spec.opts as any);
  },
  async exists(spec: PublishSpec) {
    const q = QUEUES[spec.queue];
    const jobId = (spec.opts as { jobId?: string }).jobId;
    return !!(q && jobId && (await q.getJob(jobId)));
  },
};

function requireMetering(metering: Metering | undefined, what: string): Metering {
  if (!metering || typeof metering !== 'object' || !('kind' in metering)) throw new Error(`${what}: explicit metering attribution is required`);
  return metering;
}

/** Outbox publication spec for an operator job (used by enqueueOperatorJob and by in-transaction admission). */
export function operatorJobPublishSpec(operatorJobId: string, options?: { durable?: boolean; resumePhase?: ResumePhase; recovery?: boolean }): PublishSpec {
  return {
    queue: 'operator-jobs', name: 'execute',
    data: { operatorJobId, ...(options?.resumePhase ? { resumePhase: options.resumePhase } : {}) } satisfies OperatorJobPayload,
    opts: options?.resumePhase || options?.recovery
      ? { jobId: operatorJobId, removeOnComplete: true, removeOnFail: false, attempts: 1 }
      : { jobId: operatorJobId, removeOnComplete: options?.durable ? false : true, removeOnFail: false, attempts: options?.durable ? 1 : 2, backoff: { type: 'exponential', delay: 15_000 } },
  };
}

export async function enqueueOperatorJob(operatorJobId: string, metering: Metering, options?: { durable?: boolean; resumePhase?: ResumePhase; recovery?: boolean }) {
  const spec = operatorJobPublishSpec(operatorJobId, options);
  return admitAndPublish({ sourceType: 'operator_job', sourceId: operatorJobId, metering: requireMetering(metering, 'enqueueOperatorJob'), publish: spec }, queuePublisher);
}

export async function enqueueRun(runId: string, payload: RunPayload, metering: Metering) {
  const spec: PublishSpec = {
    queue: 'test-runs', name: 'execute', data: { runId, payload },
    opts: { jobId: runId, removeOnComplete: payload.workflowRunId ? false : true, removeOnFail: false, attempts: payload.workflowRunId ? 1 : 3, backoff: { type: 'exponential', delay: 30_000 } },
  };
  return admitAndPublish({ sourceType: 'test_run', sourceId: runId, metering: requireMetering(metering, 'enqueueRun'), publish: spec }, queuePublisher);
}

export async function enqueueSelfHeal(payload: SelfHealPayload, metering: Metering) {
  const spec: PublishSpec = { queue: 'self-heal', name: 'heal', data: payload, opts: { jobId: `heal-${payload.attemptId}`, removeOnComplete: true, removeOnFail: false } };
  return admitAndPublish({ sourceType: 'self_heal', sourceId: payload.attemptId, metering: requireMetering(metering, 'enqueueSelfHeal'), publish: spec }, queuePublisher);
}

export async function enqueueSecurityScan(payload: SecurityScanPayload, metering: Metering) {
  const spec: PublishSpec = { queue: 'security-scan', name: 'scan', data: payload, opts: { jobId: `scan-${payload.jobId}`, removeOnComplete: true, removeOnFail: false } };
  return admitAndPublish({ sourceType: 'security_scan', sourceId: payload.jobId, metering: requireMetering(metering, 'enqueueSecurityScan'), publish: spec }, queuePublisher);
}

export type AgentSessionPayload = { sessionId: string; baseUrl: string; projectId: string | null; userId: string };
export async function enqueueAgentSession(payload: AgentSessionPayload, metering: Metering) {
  const spec: PublishSpec = { queue: 'agent-sessions', name: 'start-session', data: payload, opts: { jobId: payload.sessionId, attempts: 3, backoff: { type: 'fixed', delay: 5000 }, removeOnComplete: true, removeOnFail: false } };
  return admitAndPublish({ sourceType: 'agent_session', sourceId: payload.sessionId, metering: requireMetering(metering, 'enqueueAgentSession'), publish: spec }, queuePublisher);
}

/** INFRASTRUCTURE: registers a repeatable cron trigger. Starts no work itself - each tick goes through enqueueOperatorJob. */
export async function registerScheduleTrigger(payload: ScheduleTriggerPayload, repeat: { pattern: string; tz?: string }) {
  return scheduleQueue.add('scheduled-trigger', payload, { repeat, jobId: `sched-${payload.scheduleId}` });
}

export type AllureGeneratePayload = {
  runId: string;
  cwd: string;
  allureResultsDir: string;
  allureReportDir: string;
  timeoutMs: number;
  stdoutPath: string;
  stderrPath: string;
};

/** INFRASTRUCTURE: report post-processing of an already-admitted run; starts no billable work. */
export async function enqueueAllureGenerate(payload: AllureGeneratePayload) {
  return allureQueue.add('generate', payload, {
    removeOnComplete: true,
    removeOnFail: false,
    attempts: 2,
    backoff: { type: 'exponential', delay: 15_000 },
  });
}

// ── API Testing queue (functional validation — separate from security scans) ──

export type ApiTestRunPayload = {
  workflowRunId?: string;
  runId: string;
  collectionId: string;
  projectId: string;
  testCaseIds?: string[]; // undefined = run all cases in collection
};

export const apiTestQueue = createQueue<ApiTestRunPayload>('api-tests');
QUEUES['api-tests'] = apiTestQueue as Queue;

export async function enqueueApiTestRun(payload: ApiTestRunPayload, metering: Metering) {
  const spec: PublishSpec = { queue: 'api-tests', name: 'api-test-run', data: payload, opts: { jobId: payload.runId, removeOnComplete: payload.workflowRunId ? false : true, removeOnFail: false, attempts: 1 } };
  return admitAndPublish({ sourceType: 'api_test', sourceId: payload.runId, metering: requireMetering(metering, 'enqueueApiTestRun'), publish: spec }, queuePublisher);
}

// ── Evaluation Engine queue (apps/eval-service RAG/LLM metrics) — Phase 1 ──

export type EvaluationRunPayload = {
  runId: string;
  projectId: string;
};

export const evaluationQueue = createQueue<EvaluationRunPayload>('evaluation-runs');
QUEUES['evaluation-runs'] = evaluationQueue as Queue;

export async function enqueueEvaluationRun(payload: EvaluationRunPayload, metering: Metering) {
  const spec: PublishSpec = { queue: 'evaluation-runs', name: 'evaluation-run', data: payload, opts: { jobId: payload.runId, removeOnComplete: true, removeOnFail: false, attempts: 1 } };
  return admitAndPublish({ sourceType: 'evaluation', sourceId: payload.runId, metering: requireMetering(metering, 'enqueueEvaluationRun'), publish: spec }, queuePublisher);
}
