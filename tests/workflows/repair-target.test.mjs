import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadTs } from './operator-harness.mjs';
const generated = path.resolve('virtual-repair-generated'), curated = path.resolve('virtual-repair-curated');
const source = path.join(generated, 'playwright-ts-owner', 'project', 'test.spec.ts'), stagedPath = path.resolve('virtual-repair-stage/test.spec.ts');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function harness() {
  const state = {
    target: { exception: 'dev_fixture' }, mirrors: [],
    files: new Map([[source, 'original'], [stagedPath, 'patched']]),
    attempt: { status: 'running', runId: 'original-run', testCaseId: 'case', targetSpec: source, originalSpec: 'original', repairedSpec: 'patched',
      run: { projectId: 'project', environmentId: null, environment: null, project: { ownerId: 'owner' } },
      testCase: { projectId: 'project', title: 'fixture' }, testResult: { runId: 'original-run', testCaseId: 'case' },
      response: { staged: { verificationRunId: 'verification', testCaseId: 'case', stagedPath, primary: source, testTitle: 'fixture', mirrors: [], approval: 'not_required' } } },
    run: { projectId: 'project', rerunOfId: 'original-run', environmentId: null, paramsJson: { baseUrl: 'http://127.0.0.1:47811', stagedRepair: { attemptId: 'attempt', testCaseId: 'case', testTitle: 'fixture' } } },
    approval: { status: 'approved', job: { projectId: 'project', project: { ownerId: 'owner' } }, resolvedBy: 'owner', expiresAt: new Date(Date.now() + 60000), contextJson: { originalDigest: digest('original'), proposedDigest: digest('patched') } },
  };
  const db = { testHealingAttempt: { findUnique: async () => state.attempt }, curatedSuite: { findMany: async () => [] }, operatorTask: { findFirst: async () => null }, testRun: { findUnique: async () => state.run }, operatorApproval: { findUnique: async () => state.approval } };
  const target = loadTs('apps/api/src/ai/core/repair-verification-target.ts', {
    'node:fs/promises': { realpath: async p => p, readFile: async p => state.files.get(p) }, 'node:crypto': crypto,
    '../../prisma.js': { prisma: db }, '../../lib/outbound-policy.js': { checkTestTarget: async () => state.target },
    '../../lib/workflow-execution-policy.js': { authorizeWorkflowRepair: async () => {} }, '../../lib/storageRoots.js': { GENERATED_ROOT: generated, CURATED_ROOT: curated },
    './repair-safety.js': { assertRepairSafety: () => {}, repairRequiresApproval: () => false }, './repair-service.js': { curatedMirrorPaths: async () => state.mirrors }, './repair-publication.js': { assertNoRepairPublication: async () => {} },
  });
  const input = { attemptId: 'attempt', projectId: 'project', testCaseId: 'case', originalRunId: 'original-run', verificationRunId: 'verification', stagedPath, baseUrl: 'http://127.0.0.1:47811' };
  return { state, input, run: () => target.authorizeRepairVerification(input) };
}
test('correct project, result, environment, target and source binding is accepted', async () => { const h = harness(); assert.equal((await h.run()).testTitle, 'fixture'); });
for (const [name, mutate, reason] of [
  ['cross-project result', s => s.attempt.testCase.projectId = 'foreign', /association/],
  ['wrong original run', s => s.attempt.testResult.runId = 'foreign-run', /association/],
  ['wrong verification case', s => s.run.paramsJson.stagedRepair.testCaseId = 'foreign-case', /binding/],
  ['wrong verification run', s => s.attempt.response.staged.verificationRunId = 'older-run', /binding/],
  ['changed source', s => s.files.set(stagedPath, 'tampered'), /source changed/],
  ['cross-project source', s => s.attempt.targetSpec = path.join(generated, 'playwright-ts-owner', 'foreign', 'test.spec.ts'), /outside its project/],
  ['cross-project mirror', s => s.attempt.response.staged.mirrors = [path.join(curated, 'foreign/test.spec.ts')], /mirror/],
  ['protected environment', s => s.attempt.run.environment = { projectId: 'project', baseUrl: 'http://127.0.0.1:47811', isProtected: true }, /environment/],
  ['different environment origin', s => s.attempt.run.environment = { projectId: 'project', baseUrl: 'http://127.0.0.1:47812' }, /environment/],
  ['unapproved original production URL', s => s.target.exception = null, /original target URL is not permission/],
  ['revoked approval', s => { s.attempt.response.staged.approval = 'approved'; s.approval.status = 'denied'; }, /approval/],
  ['expired approval', s => { s.attempt.response.staged.approval = 'approved'; s.approval.expiresAt = new Date(0); }, /approval/],
  ['approval for another source revision', s => { s.attempt.response.staged.approval = 'approved'; s.approval.contextJson.proposedDigest = 'foreign'; }, /approval/],
  ['changed support dependency', s => { s.attempt.response.staged.dependencies = [{ source, staged: stagedPath, digest: digest('earlier') }]; }, /dependency changed/],
]) test(`worker and publication authorization reject ${name}`, async () => { const h = harness(); mutate(h.state); await assert.rejects(h.run(), reason); });
