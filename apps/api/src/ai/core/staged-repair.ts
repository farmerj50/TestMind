// apps/api/src/ai/core/staged-repair.ts
//
// Verify-before-publish for every repair strategy.
//
//   propose -> (approval when the patch adds potentially side-effecting actions) -> stage the patched
//   spec in an isolated folder -> run the complete repaired test from that folder -> only if it passed:
//   publish with a durable recovery journal to owned files -> only then promote locators.
//
// The active repository spec and curated-suite copies are never touched before verification passes,
// so a failed or declined repair leaves them byte-for-byte unchanged (no rollback needed).
// I/O is injected so the decision logic is testable with local fixtures and an in-memory DB.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { publishVerifiedFiles as publishStagedRepair } from './repair-publication.js';
import { createTwoFilesPatch } from "diff";
import { REPORT_ROOT } from "../../lib/storageRoots.js";
import { dependencyClosure } from '../../testmind/suite-sync.js';
import { assertRepairSafety, introducedSideEffects, repairRequiresApproval } from './repair-safety.js';
export { introducedSideEffects, inputValues, validateInputsPreserved } from './repair-safety.js';
import type { AiExecutionContext } from "./types.js";
import type { RuleRepairResult } from "./repair-executor.js";

export const STAGED_REPAIR_FAILED = "repair_failed";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function isStagedRepair(result: { kind: string; fixDetails?: unknown }): boolean {
  return result.kind === 'rule' || result.kind === 'llm';
}

// ── Static checks on the proposed patch ───────────────────────────────────────────────────────

// ── Staging and publication ───────────────────────────────────────────────────────────────────

export async function stageRepairArtifact(input: { attemptId: string; patchedSpec: string; repoAbsolutePath: string; root?: string }) {
  if (!/^[A-Za-z0-9_-]+$/.test(input.attemptId)) throw new Error("Invalid healing attempt id");
  const stageDir = path.join(input.root ?? REPORT_ROOT, "heal-staging", input.attemptId);
  await fs.mkdir(path.dirname(stageDir), { recursive: true });
  // Never erase a previous proposal or an interrupted publication journal on redelivery.
  await fs.mkdir(stageDir);
  const stagedPath = path.join(stageDir, path.basename(input.repoAbsolutePath));
  await fs.writeFile(stagedPath, input.patchedSpec, "utf8");
  const sourceDir = path.dirname(input.repoAbsolutePath);
  const closure = dependencyClosure(sourceDir, [input.repoAbsolutePath]);
  if (closure.unresolved.length) throw new Error('Staged repair has missing or out-of-directory dependencies; manual review required');
  const dependencies: Array<{ source: string; staged: string; digest: string }> = [];
  for (const source of closure.files.filter(file => path.resolve(file) !== path.resolve(input.repoAbsolutePath))) {
    const real = await fs.realpath(source), rel = path.relative(sourceDir, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Repair dependency escapes source directory');
    const staged = path.join(stageDir, path.relative(sourceDir, source));
    const content = await fs.readFile(source);
    await fs.mkdir(path.dirname(staged), { recursive: true }); await fs.writeFile(staged, content);
    dependencies.push({ source, staged, digest: createHash('sha256').update(content).digest('hex') });
  }
  return { stageDir, stagedPath, dependencies };
}

/**
 * Publish the verified spec to the active file and its owned mirrors using a durable undo journal. Every existing
 * target must still hold the original spec the repair was proposed against; otherwise nothing is
 * written. Each file is replaced by rename from a sibling temp file; if any rename fails, files
 * already replaced are restored to the original. Process crashes recover on the next guarded read;
 * ambiguous ownership or intervening edits block execution and require review.
 */
export { publishVerifiedFiles as publishStagedRepair } from './repair-publication.js';

type AttemptRow = { id: string; status: string; runId: string; testCaseId: string; originalSpec: string | null; repairedSpec: string | null; targetSpec: string | null; response: unknown };
export type StagedRepairDb = {
  testHealingAttempt: {
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
    findUnique(args: { where: { id: string }; select?: unknown }): Promise<AttemptRow | null>;
  };
  testCase: { findUnique(args: { where: { id: string }; select?: unknown }): Promise<{ title: string } | null> };
  testResult: { findFirst(args: { where: { runId: string; testCaseId: string; status: string } }): Promise<unknown | null> };
};

export type StagedRepairRecord = {
  stagedPath: string;
  stageDir: string;
  primary: string;
  mirrors: string[];
  originalDigest: string;
  verificationRunId: string;
  testCaseId: string;
  testTitle: string;
  sideEffects: string[];
  approval: string;
  dependencies?: Array<{ source: string; staged: string; digest: string }>;
};

export type StageDeps = {
  db: StagedRepairDb;
  approve: (attemptId: string, context: AiExecutionContext, patchedSpec: string, opts: { required: boolean }) => Promise<"approved" | "not_required" | "unavailable">;
  mirrors: (projectId: string, repoAbsolutePath: string) => Promise<string[]>;
  /** Creates the verification TestRun row (not yet queued) and returns its id plus a function that queues it. */
  createVerificationRun: (input: { attemptId: string; stagedPath: string; testCaseId: string; testTitle: string }) => Promise<{ runId: string; queue: () => Promise<void> }>;
  root?: string;
};

export type StageOutcome = "verifying" | "needs_review";

export async function stageAndVerifyRepair(
  input: { attemptId: string; context: AiExecutionContext; repairResult: RuleRepairResult },
  deps: StageDeps
): Promise<StageOutcome> {
  const { attemptId, context, repairResult } = input;
  const original = context.specContent ?? "";
  const patched = repairResult.patchedSpec;
  const fixDetails = (repairResult.fixDetails ?? {}) as Record<string, any>;

  assertRepairSafety(original, patched, context.job.adapterId);
  if (context.job.projectId !== context.scope.projectId || context.job.attemptId !== attemptId) throw new Error('Repair context association mismatch');

  const sideEffects = introducedSideEffects(original, patched);
  const required = repairRequiresApproval(original, patched);
  const approval = await deps.approve(attemptId, context, patched, { required });
  const proposal = { originalSpec: original, repairedSpec: patched, targetSpec: context.repoAbsolutePath };
  if (approval === "unavailable" || required && approval !== 'approved') {
    await deps.db.testHealingAttempt.update({
      where: { id: attemptId },
      data: {
        ...proposal,
        status: "needs_review",
        summary: `Repair proposed but not executed: it adds ${sideEffects.join(", ")} action(s) that may have side effects and no approval is available`,
        response: { fixType: repairResult.fixType, fixDetails, rerunQueued: false, approval, sideEffects },
      },
    });
    return "needs_review";
  }

  await deps.db.testHealingAttempt.update({ where: { id: attemptId }, data: proposal });
  const mirrors = new Set<string>(await deps.mirrors(context.scope.projectId, context.repoAbsolutePath));
  // Do not treat an arbitrary runSpecPath as an owned mirror. Only the project-scoped resolver
  // may add mirror destinations.
  const { stageDir, stagedPath, dependencies } = await stageRepairArtifact({ attemptId, patchedSpec: patched, repoAbsolutePath: context.repoAbsolutePath, root: deps.root });
  try {
    const testCase = await deps.db.testCase.findUnique({ where: { id: context.job.testCaseId }, select: { title: true } });
    const testTitle = testCase?.title ?? context.failure.testTitle ?? "";
    if (!testTitle) throw new Error("Cannot verify a repair without the test title");
    const run = await deps.createVerificationRun({ attemptId, stagedPath, testCaseId: context.job.testCaseId, testTitle });
    const staged: StagedRepairRecord = {
      stagedPath, stageDir, primary: context.repoAbsolutePath, mirrors: [...mirrors], originalDigest: digest(original),
      verificationRunId: run.runId, testCaseId: context.job.testCaseId, testTitle, sideEffects, approval, dependencies,
    };
    // Recorded before queueing so the run can never finish before its attempt knows about it.
    await deps.db.testHealingAttempt.update({
      where: { id: attemptId },
      data: {
        ...proposal,
        status: "running",
        summary: `${repairResult.summary}; staged for verification (run ${run.runId})`,
        response: { fixType: repairResult.fixType, fixDetails, rerunQueued: true, staged, testTitle },
      },
    });
    await run.queue();
    return "verifying";
  } catch (err) {
    // Preserve the proposal and evidence even if queueing or setup fails.
    throw err;
  }
}

export type FinalizeDeps = {
  db: StagedRepairDb;
  authorize?: () => Promise<void>;
  /** Called only after a successful publication; promotes this attempt's locators. */
  promote?: (attempt: { id: string; runId: string }) => Promise<void>;
};

/** Called by the run worker when a staged-verification run ends (passed, failed or crashed). */
export async function finalizeStagedRepair(
  input: { attemptId: string; runId: string; summary: { passed: number; failed: number; total: number }; runOk: boolean },
  deps: FinalizeDeps
): Promise<"succeeded" | "failed" | "ignored"> {
  const attempt = await deps.db.testHealingAttempt.findUnique({ where: { id: input.attemptId } });
  const staged = (attempt?.response as any)?.staged as StagedRepairRecord | undefined;
  if (!attempt || !staged || staged.verificationRunId !== input.runId || attempt.status !== "running") return "ignored";
  const response = attempt.response as Record<string, any>;
  const original = attempt.originalSpec ?? "";
  const patched = attempt.repairedSpec ?? "";
  const executionAfter = input.summary;
  const fail = async (reason: string) => {
    await deps.db.testHealingAttempt.update({
      where: { id: attempt.id },
      data: { status: "failed", error: `${STAGED_REPAIR_FAILED}: ${reason}`.slice(0, 900), executionAfter, response: { ...response, staged: { ...staged, outcome: "not_published", reason } } },
    });
    // Never delete staged evidence or a publication journal requiring recovery.
    return "failed" as const;
  };

  const testPassed = await deps.db.testResult.findFirst({ where: { runId: input.runId, testCaseId: attempt.testCaseId, status: "passed" } });
  if (!input.runOk || input.summary.failed > 0 || input.summary.total !== 1 || input.summary.passed !== 1 || !testPassed || staged.testCaseId !== attempt.testCaseId) {
    return fail(`verification did not pass (${input.summary.passed}/${input.summary.total} passed); original spec left unchanged`);
  }
  if (digest(original) !== staged.originalDigest) return fail("proposal record changed after staging");
  try {
    assertRepairSafety(original, patched);
    if (repairRequiresApproval(original, patched) && staged.approval !== 'approved') throw new Error('Repair execution was not approved');
    if (!deps.authorize) throw new Error('Publication requires current execution authorization');
    await deps.authorize();
  } catch (err) { return fail(String(err)); }

  const published = await publishStagedRepair({ primary: staged.primary, mirrors: staged.mirrors, originalSpec: original, patchedSpec: patched, stagedPath: staged.stagedPath });
  if ("reason" in published) return fail(`verified but not published: ${published.reason}`);

  await deps.db.testHealingAttempt.update({
    where: { id: attempt.id },
    data: {
      status: "succeeded",
      error: null,
      executionAfter,
      diff: createTwoFilesPatch(path.basename(staged.primary), path.basename(staged.primary), original, patched),
      confidenceScore: 100,
      response: { ...response, staged: { ...staged, outcome: "published", publishedAt: new Date().toISOString(), files: published.files } },
    },
  });
  // Keep the verified source and journal for audit and idempotent crash recovery.
  if (deps.promote) await deps.promote({ id: attempt.id, runId: attempt.runId }).catch((err) => console.warn("[self-heal] staged repair promotion failed", err));
  return "succeeded";
}
