import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { prisma } from '../../prisma.js';
import { checkTestTarget } from '../../lib/outbound-policy.js';
import { authorizeWorkflowRepair } from '../../lib/workflow-execution-policy.js';
import { GENERATED_ROOT, CURATED_ROOT } from '../../lib/storageRoots.js';
import { assertRepairSafety, repairRequiresApproval } from './repair-safety.js';
import { curatedMirrorPaths } from './repair-service.js';
import { assertNoRepairPublication } from './repair-publication.js';

export async function authorizeRepairTarget(baseUrl: string) {
  const target = await checkTestTarget(baseUrl);
  if (target.exception !== 'dev_fixture') throw new Error('Repair verification requires an explicitly authorized local development fixture; original target URL is not permission');
}

/** Original-run URLs are evidence, never authorization for a new repair execution. */
export async function authorizeRepairVerification(input: {
  attemptId: string; projectId: string; testCaseId: string; originalRunId: string; baseUrl: string;
  verificationRunId?: string; stagedPath?: string;
}, db: any = prisma) {
  const attempt = await db.testHealingAttempt.findUnique({ where: { id: input.attemptId }, include: {
    run: { include: { environment: true, project: true } }, testCase: true, testResult: true,
  } });
  if (!attempt || attempt.runId !== input.originalRunId || attempt.run.projectId !== input.projectId
    || attempt.testCaseId !== input.testCaseId || attempt.testCase.projectId !== input.projectId
    || attempt.testResult.runId !== input.originalRunId || attempt.testResult.testCaseId !== input.testCaseId
    || attempt.status !== 'running') throw new Error('Repair attempt/project/result association is invalid');
  if (!attempt.targetSpec) throw new Error('Repair has no bound source');
  const primary = path.resolve(attempt.targetSpec);
  const inside = (root: string, file: string) => { const rel = path.relative(root, file); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
  const roots = [path.resolve(GENERATED_ROOT, `playwright-ts-${attempt.run.project.ownerId}`, input.projectId)];
  const suites = await db.curatedSuite.findMany({ where: { projectId: input.projectId }, select: { rootRel: true } });
  for (const suite of suites) {
    const root = path.resolve(CURATED_ROOT, suite.rootRel);
    if (inside(path.resolve(CURATED_ROOT), root)) roots.push(root);
  }
  const canonical = await fs.realpath(primary);
  if (!roots.some(root => inside(root, primary) && inside(root, canonical))) throw new Error('Repair source is outside its project-owned storage');
  await assertNoRepairPublication(primary);
  assertRepairSafety(attempt.originalSpec ?? '', attempt.repairedSpec ?? '');
  const env = attempt.run.environment;
  if (env && (env.projectId !== input.projectId || env.isProtected || env.requiresApproval
    || new URL(env.baseUrl).origin !== new URL(input.baseUrl).origin)) throw new Error('Repair verification environment is not authorized');
  // Fail closed until there is a dedicated, non-production repair-target authorization contract.
  // Only the existing server-owned, exact development fixture allowlist authorizes execution.
  await authorizeRepairTarget(input.baseUrl);
  await authorizeWorkflowRepair(input.originalRunId, input.projectId);
  const task = await db.operatorTask.findFirst({ where: { type: 'repair', job: { projectId: input.projectId }, inputJson: { path: ['healingAttemptId'], equals: input.attemptId } }, include: { job: true } });
  if (task && ['canceled', 'paused', 'blocked'].includes(task.job.status)) throw new Error('Repair owning job is not authorized to execute');
  const staged = attempt.response?.staged;
  if (input.verificationRunId) {
    const run = await db.testRun.findUnique({ where: { id: input.verificationRunId } });
    if (!staged || staged.verificationRunId !== input.verificationRunId || staged.testCaseId !== input.testCaseId
      || !run || run.projectId !== input.projectId || run.rerunOfId !== input.originalRunId
      || run.environmentId !== attempt.run.environmentId || run.paramsJson?.baseUrl !== input.baseUrl
      || path.resolve(staged.stagedPath) !== path.resolve(input.stagedPath ?? '')
      || staged.primary !== attempt.targetSpec || staged.testTitle !== attempt.testCase.title
      || run.paramsJson?.stagedRepair?.testCaseId !== input.testCaseId
      || run.paramsJson?.stagedRepair?.attemptId !== input.attemptId
      || run.paramsJson?.stagedRepair?.testTitle !== attempt.testCase.title) throw new Error('Staged verification binding is invalid');
    const ownedMirrors = new Set(await curatedMirrorPaths(input.projectId, primary));
    if (staged.mirrors.some((file: string) => !ownedMirrors.has(file))) throw new Error('Repair mirror is outside its project-owned storage');
    if (await fs.readFile(staged.stagedPath, 'utf8') !== attempt.repairedSpec) throw new Error('Staged verification source changed');
    for (const dependency of staged.dependencies ?? []) {
      for (const file of [dependency.source, dependency.staged]) {
        if (createHash('sha256').update(await fs.readFile(file)).digest('hex') !== dependency.digest) throw new Error('Repair dependency changed after staging');
      }
    }
    if (repairRequiresApproval(attempt.originalSpec, attempt.repairedSpec) && staged.approval !== 'approved') throw new Error('Repair actions require approval');
    if (staged.approval === 'approved') {
      const approval = await db.operatorApproval.findUnique({ where: { id: `repair-${input.attemptId}` }, include: { job: { include: { project: true } } } });
      const digest = (text: string) => createHash('sha256').update(text).digest('hex');
      if (!approval || approval.status !== 'approved' || approval.job.projectId !== input.projectId
        || approval.resolvedBy !== approval.job.project.ownerId || !approval.expiresAt || approval.expiresAt <= new Date()
        || approval.contextJson?.originalDigest !== digest(attempt.originalSpec ?? '')
        || approval.contextJson?.proposedDigest !== digest(attempt.repairedSpec ?? '')) throw new Error('Repair approval is no longer valid');
    }
  }
  return { environmentId: attempt.run.environmentId, testTitle: attempt.testCase.title };
}
