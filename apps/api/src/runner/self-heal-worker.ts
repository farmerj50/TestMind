import "dotenv/config";
import { Worker, Job } from 'bullmq';
import path from 'path';
import { redis } from './redis.js';
import { prisma } from '../prisma.js';
import type { SelfHealPayload, RunPayload } from './queue.js';
import { enqueueRun } from './queue.js';
import { DEFAULT_FRAMEWORK_ID } from "@testmind/core/framework";
import { executeAutonomousRepairAction } from "../ai/core/action-service.js";
import {
  curatedMirrorPaths,
  recordRepairFailure,
} from "../ai/core/repair-service.js";
import { approveRepairProposal } from "../ai/core/repair-approval.js";
import { isStagedRepair, stageAndVerifyRepair } from "../ai/core/staged-repair.js";
import { authorizeRepairVerification } from '../ai/core/repair-verification-target.js';
import type { AiExecutionContext } from "../ai/core/types.js";
import { readSelfHealPolicy } from "../ai/core/policy.js";

const TestRunStatus = {
  queued: "queued",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
} as const;

const HealingStatus = {
  queued: "queued",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
} as const;


// Verification run for a staged (not yet published) repair: runs the complete repaired test from its
// isolated staging folder against the attempt's own target. It never self-heals itself, and its
// results are attributed to the attempt's test case (see worker.ts stagedRepair handling).
export async function createStagedVerificationRun(
  job: SelfHealPayload,
  context: AiExecutionContext,
  input: { attemptId: string; stagedPath: string; testCaseId: string; testTitle: string }
) {
  const baseUrl = (job.baseUrl ?? context.job.baseUrl ?? "").trim();
  if (!baseUrl) throw new Error("A staged repair needs the original target base URL to be verified");
  const authorized = await authorizeRepairVerification({ attemptId: input.attemptId, projectId: job.projectId, testCaseId: input.testCaseId, originalRunId: job.runId, baseUrl });
  const adapterId = job.adapterId || DEFAULT_FRAMEWORK_ID;
  const project = await prisma.project.findUnique({ where: { id: job.projectId }, select: { sharedSteps: true } });
  const params: Record<string, any> = {
    adapterId,
    mode: "ai",
    baseUrl,
    targetSpec: input.stagedPath,
    requestedGrep: `(?:^|\\s)${input.testTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
    disableAutoSelfHeal: true,
    targetPolicy: 'test_target',
    stagedRepair: { attemptId: input.attemptId, testCaseId: input.testCaseId, testTitle: input.testTitle },
  };
  if (job.headed !== undefined) params.headful = job.headed;
  if (project?.sharedSteps !== undefined) params.sharedSteps = project.sharedSteps;
  if (context.repoRoot) params.localRepoRoot = context.repoRoot;
  const run = await prisma.testRun.create({
    data: { projectId: job.projectId, environmentId: authorized.environmentId, rerunOfId: job.runId, status: TestRunStatus.queued, trigger: "self-heal", paramsJson: params },
  });
  const payload: RunPayload = {
    projectId: job.projectId,
    adapterId,
    localRepoRoot: context.repoRoot,
    file: input.stagedPath,
    grep: params.requestedGrep,
    baseUrl,
    livePreview: false,
    targetPolicy: 'test_target',
  };
  if (job.headed !== undefined) payload.headed = job.headed;
  return {
    runId: run.id,
    queue: async () => {
      try {
        await enqueueRun(run.id, payload, { kind: "child", rootType: "test_run", rootId: job.runId });
        console.log("[self-heal] queued staged verification run", run.id, "for attempt", input.attemptId);
      } catch (err) {
        await prisma.testRun.update({ where: { id: run.id }, data: { status: TestRunStatus.failed, finishedAt: new Date(), error: String(err) } });
        throw err;
      }
    },
  };
}

const SELF_HEAL_POLICY = readSelfHealPolicy();

console.log("[self-heal] config", {
  structuredPatch: SELF_HEAL_POLICY.repair.structuredPatch,
  allowFullRewriteFallback: SELF_HEAL_POLICY.repair.allowFullRewriteFallback,
  structuredTimeoutMs: SELF_HEAL_POLICY.repair.structuredTimeoutMs,
  totalTimeoutMs: SELF_HEAL_POLICY.repair.totalTimeoutMs,
  maxPatchOps: SELF_HEAL_POLICY.repair.maxPatchOps,
  maxPatchText: SELF_HEAL_POLICY.repair.maxPatchText,
  healOnly: SELF_HEAL_POLICY.healOnly,
  tier2LiveProbeEnabled: SELF_HEAL_POLICY.liveProbe.enabled,
  tier2AutoPromoteEnabled: SELF_HEAL_POLICY.liveProbe.autoPromoteEnabled,
});

export const selfHealWorker = new Worker(
  'self-heal',
  async (job: Job<SelfHealPayload>) => {
    const { attemptId } = job.data;
    const skipAutoRerun = job.data.skipAutoRerun === true;

    await prisma.testHealingAttempt.update({
      where: { id: attemptId },
      data: { status: HealingStatus.running },
    });

    try {
      console.log(
        `[self-heal] starting attempt ${attemptId} for run ${job.data.runId} (testResult=${job.data.testResultId})`
      );

      const { context, repairResult } = await executeAutonomousRepairAction({
        job: job.data,
        policy: SELF_HEAL_POLICY,
      });


      // Every repair is verified before publication: staged in isolation, approved when it may
      // add side-effecting actions, run in full, and only then written to the active spec.
      if (isStagedRepair(repairResult)) {
        const proposal = repairResult.kind === 'rule' ? repairResult : {
          kind: 'rule' as const, patchedSpec: repairResult.patchedSpec, summary: repairResult.summary,
          note: 'AI proposal; verification required', fixType: 'llm_patch_fixed' as const,
          fixDetails: { mode: repairResult.mode },
        };
        if (SELF_HEAL_POLICY.healOnly || skipAutoRerun) {
          await prisma.testHealingAttempt.update({
            where: { id: attemptId },
            data: {
              status: "needs_review",
              summary: "Repair proposed but not published: caller disabled the staged verification run it requires",
              originalSpec: context.specContent ?? "",
              repairedSpec: repairResult.patchedSpec,
              targetSpec: context.repoAbsolutePath,
              response: { fixType: proposal.fixType, fixDetails: proposal.fixDetails, rerunQueued: false } as any,
            },
          });
          return;
        }
        const outcome = await stageAndVerifyRepair(
          { attemptId, context, repairResult: proposal },
          {
            db: prisma as any,
            approve: approveRepairProposal,
            mirrors: curatedMirrorPaths,
            createVerificationRun: (input) => createStagedVerificationRun(job.data, context, input),
          }
        );
        console.log(`[self-heal] attempt ${attemptId}: repair ${outcome === "verifying" ? "staged for verification" : "held for review (not executed)"}`);
        return;
      }

      throw new Error('Repair strategy has no staged verification contract');
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      await recordRepairFailure({ attemptId, message: msg });
      console.error(`[self-heal] attempt ${attemptId} failed:`, err);
      throw err;
    }
  },
  { connection: redis, concurrency: SELF_HEAL_POLICY.workerConcurrency }
);

selfHealWorker.on('failed', (job, err) => {
  console.error(`[self-heal] job ${job?.id} failed:`, err);
});

selfHealWorker.on('completed', (job) => {
  console.log(
    `[self-heal] job ${job?.id} (run ${job?.data?.runId ?? 'unknown'}) completed`
  );
});
