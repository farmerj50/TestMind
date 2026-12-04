import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../workflows/operator-harness.mjs';

const services = loadTs('apps/api/src/public-api/v1/services.ts', {
  '../../prisma.js': { prisma: {} },
  '../../config/env.js': { validatedEnv: {} },
  '../../lib/outbound-policy.js': { checkTestTarget: async value => ({ url: new URL(value) }) },
  '../../runner/operator-qa-policy.js': { resolveOperatorQaBaseUrl: () => undefined },
  '../../lib/git-url.js': { isLikelyGitRepoUrl: () => false },
  '../../lib/licensing/admission.js': { admitInTx: async () => ({ blocked: null }) },
  '../../runner/queue.js': { operatorJobPublishSpec: () => ({}) },
  '../../routes/operatorQe.js': { buildQeJobData: () => ({}) },
  '../../runner/qe-orchestrator.js': { qeContextOf: () => null },
  '../../lib/artifact-references.js': { publicArtifactReferences: value => value },
  '../../lib/copilot/redact.js': { redactForCopilot: value => value },
  './http.js': { ApiError: class ApiError extends Error {} },
});

function fixtureDb(rows, runIds = ['run-1']) {
  const ordered = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const runs = runIds.map((id, index) => ({
    id, status: 'succeeded', summary: null, error: null,
    createdAt: new Date(1_000 + index), startedAt: new Date(1_000 + index), finishedAt: new Date(2_000 + index),
    _count: { results: rows.filter(row => row.runId === id).length },
  }));
  let resultQueries = 0;
  const db = {
    testRun: { findMany: async () => runs },
    testResult: { findMany: async query => {
      resultQueries++;
      const start = query.cursor ? ordered.findIndex(row => row.id === query.cursor.id) + (query.skip ?? 0) : 0;
      return ordered.slice(start, start + query.take);
    } },
  };
  return { db, get resultQueries() { return resultQueries; } };
}

test('authoritative outcome, JSON results and JUnit include a failure after 5,000 rows', async () => {
  const at = new Date('2026-12-02T00:00:00.000Z');
  const rows = Array.from({ length: 5_001 }, (_, index) => ({
    id: `result-${String(index).padStart(5, '0')}`,
    runId: 'run-1', status: index === 5_000 ? 'failed' : 'passed', durationMs: index,
    message: index === 5_000 ? 'late failure' : null, createdAt: new Date(at.getTime() + index),
    testCase: { id: `case-${index}`, title: `case ${index}` },
  }));
  const f = fixtureDb(rows);
  const job = { id: 'job', status: 'succeeded', error: null, finishedAt: new Date() };
  const outcome = await services.executionOutcome(job, ['run-1'], 'project', f.db);
  assert.deepEqual([outcome.result, outcome.total, outcome.passed, outcome.failed, outcome.complete], ['failed', 5_001, 5_000, 1, true]);
  const data = await services.resultsForRuns(['run-1'], 'project', f.db);
  assert.equal(data.results.length, 5_001);
  assert.equal(data.results.at(-1).status, 'failed');
  assert.match(services.toJUnit(job.id, data), /tests="5001" failures="1" errors="0"/);
  assert.ok(f.resultQueries >= 12, 'both aggregate and presentation paths page through every persisted row');
});

test('latest-attempt selection stays deterministic across more than 5,000 attempts', async () => {
  const sameTime = new Date('2026-12-02T01:00:00.000Z');
  const rows = Array.from({ length: 5_002 }, (_, index) => ({
    id: `attempt-${String(index).padStart(5, '0')}`,
    runId: 'run-1', status: index === 5_001 ? 'failed' : 'passed', durationMs: 1, message: null,
    createdAt: sameTime, testCase: { id: 'case-one', title: 'one heavily retried case' },
  }));
  const f = fixtureDb(rows);
  const data = await services.latestResults(['run-1'], 'project', f.db);
  assert.equal(data.results.length, 1);
  assert.deepEqual([data.results[0].status, data.results[0].attempts, data.results[0].id], ['failed', 5_002, 'attempt-05001']);
  assert.ok(f.resultQueries >= 6);
});
