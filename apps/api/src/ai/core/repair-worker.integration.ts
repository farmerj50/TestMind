// Opt-in, bounded, local-only. Uses actual queue admission, Redis, BullMQ, Prisma and Playwright.
// node --import tsx --test --test-force-exit apps/api/src/ai/core/repair-worker.integration.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Redis } from 'ioredis';

test('staged repairs through isolated real Redis/BullMQ worker and local browser fixture', { timeout: 240_000 }, async t => {
  await import('../../config/env.js');
  assert.equal(new URL(process.env.DATABASE_URL!).hostname, '127.0.0.1', 'local database only');
  assert.equal(new URL(process.env.REDIS_URL!).hostname, '127.0.0.1', 'local Redis only');
  const repo = path.resolve(process.cwd());
  assert.ok(await fs.stat(path.join(repo, 'tm-ai.playwright.config.mjs')), 'run from repository root');
  const root = await fs.mkdtemp(path.join(repo, 'repair-worker-fixture-'));
  let child: ChildProcess | undefined;
  const log: string[] = [];
  const fixtureHits: string[] = [];
  let interruptedResponse: http.ServerResponse | undefined, resumeFixture = false;
  const fixture = http.createServer((req, res) => {
    fixtureHits.push(req.url ?? '');
    if (req.url === '/interrupt' && !resumeFixture) { interruptedResponse = res; return; }
    res.setHeader('content-type', 'text/html');
    res.end('<h1 id="correct">Local repair fixture</h1><button>Save</button>');
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const baseUrl = `http://127.0.0.1:${(fixture.address() as any).port}`;
  const connection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1 });
  let dbIndex = 0;
  for (let i = 15; i > 0; i--) { await connection.select(i); if (await connection.dbsize() === 0 && await connection.set('tm-repair-fixture-owner', String(process.pid), 'NX')) { dbIndex = i; break; } }
  assert.ok(dbIndex, 'an unused Redis logical database is required; never consume existing queues');
  Object.assign(process.env, {
    NODE_ENV: 'test', REDIS_URL: `redis://127.0.0.1:6379/${dbIndex}`,
    TM_GENERATED_ROOT: path.join(root, 'generated'), TM_CURATED_ROOT: path.join(root, 'curated'), TM_REPORT_ROOT: path.join(root, 'reports'),
    TM_OUTBOUND_DEV_FIXTURES: baseUrl, SELF_HEAL_LIVE_PROBE_ENABLED: '0', SELF_HEAL_LIVE_PROBE_AUTO_PROMOTE_ENABLED: '0',
    ENABLE_AI_ANALYSIS: '0', E2E_EMAIL: '', E2E_PASS: '', TM_WORKERS: '1', TM_TEST_TIMEOUT_MS: '4000', TM_EXPECT_TIMEOUT_MS: '500',
  });
  // config/env was read for the local-host guard, before selecting our isolated Redis DB.
  const { validatedEnv } = await import('../../config/env.js');
  validatedEnv.REDIS_URL = process.env.REDIS_URL!;
  const { prisma } = await import('../../prisma.js');
  const { stageAndVerifyRepair } = await import('./staged-repair.js');
  const { curatedMirrorPaths } = await import('./repair-service.js');
  const { createStagedVerificationRun, selfHealWorker } = await import('../../runner/self-heal-worker.js');
  const { redis } = await import('../../runner/redis.js');
  const { promoteVerifiedLiveSelectors } = await import('../../lib/locator-promotion.js');
  await selfHealWorker.close(); // Proposal is supplied explicitly; no AI job is queued.
  t.after(async () => {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    fixture.closeAllConnections(); await new Promise<void>(r => fixture.close(() => r()));
    await fs.writeFile(path.join(root, 'worker.log'), log.join(''));
    await connection.quit(); await redis.quit(); await prisma.$disconnect();
    console.log('LOCAL_REPAIR_EVIDENCE', JSON.stringify({ root, dbIndex, fixtureHits: fixtureHits.length }));
  });
  const startWorker = async () => {
    child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/runner/worker.ts'], { cwd: repo, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout!.on('data', b => log.push(String(b))); child.stderr!.on('data', b => log.push(String(b)));
    await new Promise(r => setTimeout(r, 1200));
    assert.equal(child.exitCode, null, log.join('').slice(-4000));
  };
  const owner = `repair-worker-${Date.now()}`;
  await prisma.user.create({ data: { id: owner } });
  const project = await prisma.project.create({ data: { ownerId: owner, name: owner, repoUrl: baseUrl } });
  const foreign = await prisma.project.create({ data: { ownerId: owner, name: `${owner}-foreign`, repoUrl: baseUrl } });
  const suiteDir = path.join(process.env.TM_CURATED_ROOT!, project.id);
  await fs.mkdir(suiteDir, { recursive: true });
  await prisma.curatedSuite.create({ data: { projectId: project.id, name: 'Local repair fixture', rootRel: project.id } });
  const entries: any[] = [];
  const setup = async (name: string, selector = '#correct') => {
    const title = `fixture ${name}`;
    const original = `import { test, expect } from '@playwright/test';\ntest(${JSON.stringify(title)}, async ({ page }) => {\n await page.goto('/');\n await expect(page.locator('#outdated')).toHaveText('Local repair fixture');\n});\n`;
    const patched = original.replace('#outdated', selector);
    const primary = path.join(process.env.TM_GENERATED_ROOT!, `playwright-ts-${owner}`, project.id, `${name}.spec.ts`);
    const mirror = path.join(suiteDir, `${name}.spec.ts`);
    await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.writeFile(primary, original); await fs.writeFile(mirror, original);
    const tc = await prisma.testCase.create({ data: { projectId: project.id, title } });
    const run = await prisma.testRun.create({ data: { projectId: project.id, status: 'failed', paramsJson: { baseUrl } } });
    // Only the original failure is synthetic setup; all verification results are written by the real worker.
    const result = await prisma.testResult.create({ data: { runId: run.id, testCaseId: tc.id, status: 'failed', message: 'Synthetic locator failure for local harness' } });
    const attempt = await prisma.testHealingAttempt.create({ data: { runId: run.id, testCaseId: tc.id, testResultId: result.id, status: 'running' } });
    const job: any = { projectId: project.id, runId: run.id, testCaseId: tc.id, testResultId: result.id, attemptId: attempt.id, adapterId: 'playwright-ts', baseUrl };
    const context: any = { job, scope: { projectId: project.id }, specContent: original, repoRoot: repo, repoAbsolutePath: primary, failure: { testTitle: title } };
    const repair: any = { kind: 'rule', patchedSpec: patched, summary: 'Synthetic verified selector proposal', note: 'local harness', fixType: 'rule_fixed', fixDetails: { pendingLocatorPromotion: [{ projectId: project.id, pagePath: '/', bucket: 'locators', name, selector, matchCount: 1, semanticVerified: true }] } };
    const item = { name, original, patched, primary, mirror, tc, run, attempt, job, context, repair, verifyId: '' }; entries.push(item); return item;
  };
  const stage = async (s: any, beforeQueue?: (id: string) => Promise<void>) => stageAndVerifyRepair({ attemptId: s.attempt.id, context: s.context, repairResult: s.repair }, {
    db: prisma as any, approve: async (_a, _b, _c, opts) => opts.required ? 'unavailable' : 'not_required', mirrors: curatedMirrorPaths,
    createVerificationRun: async input => {
      const created = await createStagedVerificationRun(s.job, s.context, input); s.verifyId = created.runId;
      return { runId: created.runId, queue: async () => { await beforeQueue?.(created.runId); await created.queue(); } };
    },
  });
  const waitFor = async (s: any, timeout = 50_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const a = await prisma.testHealingAttempt.findUniqueOrThrow({ where: { id: s.attempt.id } });
      if (['succeeded', 'failed'].includes(a.status)) return a;
      await new Promise(r => setTimeout(r, 250));
    }
    assert.fail(`Worker timed out: ${s.name}\n${log.join('').slice(-6500)}`);
  };
  const unchanged = async (s: any) => { assert.equal(await fs.readFile(s.primary, 'utf8'), s.original); assert.equal(await fs.readFile(s.mirror, 'utf8'), s.original); };
  await startWorker();
  await t.test('valid proposal stages, verifies one exact case, publishes owned copies, then permits promotion', async () => {
    const s = await setup('valid');
    await stage(s, async () => { await unchanged(s); await promoteVerifiedLiveSelectors({ originalRunId: s.run.id, rerunId: s.verifyId, projectId: project.id, userId: owner }); assert.deepEqual((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).sharedSteps, {}); });
    const a = await waitFor(s); assert.equal(a.status, 'succeeded', a.error ?? log.join('').slice(-5000));
    assert.equal(await fs.readFile(s.primary, 'utf8'), s.patched); assert.equal(await fs.readFile(s.mirror, 'utf8'), s.patched);
    const results = await prisma.testResult.findMany({ where: { runId: s.verifyId } });
    assert.equal(results.length, 1); assert.equal(results[0].testCaseId, s.tc.id); assert.equal(results[0].status, 'passed');
    assert.equal((a.response as any).staged.verificationRunId, s.verifyId);
    await promoteVerifiedLiveSelectors({ originalRunId: s.run.id, rerunId: s.verifyId, projectId: project.id, userId: owner, onlyAttemptIds: [a.id] });
    assert.equal(((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).sharedSteps as any)?.pages?.['/']?.locators?.valid, '#correct');
    assert.deepEqual((await prisma.project.findUniqueOrThrow({ where: { id: foreign.id } })).sharedSteps, {});
  });
  await t.test('invalid locator fails real verification without publishing', async () => {
    const s = await setup('invalid', '#never-matches'); await stage(s); assert.equal((await waitFor(s)).status, 'failed'); await unchanged(s);
  });
  await t.test('unapproved click never queues or executes', async () => {
    const s = await setup('unapproved'); s.repair.patchedSpec = s.patched.replace(" await expect", " await page.getByRole('button').click();\n await expect");
    assert.equal(await stage(s), 'needs_review'); assert.equal(s.verifyId, ''); await unchanged(s);
  });
  await t.test('canceled verification leaves originals untouched', async () => {
    const s = await setup('canceled'); await stage(s, async id => { await redis.set(`cancel:run:${id}`, '1'); });
    assert.equal((await waitFor(s)).status, 'failed'); await unchanged(s);
  });
  await t.test('changed original refuses publication after successful real verification', async () => {
    const s = await setup('changed'); await stage(s, async () => { await fs.writeFile(s.primary, `${s.original}// human edit\n`); });
    const a = await waitFor(s); assert.equal(a.status, 'failed'); assert.match(a.error!, /changed since/);
    assert.equal(await fs.readFile(s.primary, 'utf8'), `${s.original}// human edit\n`); assert.equal(await fs.readFile(s.mirror, 'utf8'), s.original);
  });
  await t.test('cross-project source is refused before queueing or writing', async () => {
    const s = await setup('foreign'); s.context.scope.projectId = foreign.id;
    await assert.rejects(stage(s), /association mismatch/); assert.equal(s.verifyId, ''); await unchanged(s);
  });
  await t.test('worker process interrupted during navigation recovers stalled job without partial publication', async () => {
    const s = await setup('interrupted');
    s.original = s.original.replace("page.goto('/')", "page.goto('/interrupt')");
    s.patched = s.patched.replace("page.goto('/')", "page.goto('/interrupt')");
    s.context.specContent = s.original; s.repair.patchedSpec = s.patched;
    await fs.writeFile(s.primary, s.original); await fs.writeFile(s.mirror, s.original);
    await stage(s);
    const deadline = Date.now() + 20_000;
    while (!interruptedResponse && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    assert.ok(interruptedResponse, log.join('').slice(-4000));
    const exited = once(child!, 'exit'); child!.kill(); await exited;
    await unchanged(s);
    assert.equal((await prisma.testHealingAttempt.findUniqueOrThrow({ where: { id: s.attempt.id } })).status, 'running');
    resumeFixture = true; interruptedResponse.destroy();
    await startWorker();
    const a = await waitFor(s, 100_000); assert.equal(a.status, 'succeeded', a.error ?? 'stalled recovery failed');
    assert.equal(await fs.readFile(s.primary, 'utf8'), s.patched); assert.equal(await fs.readFile(s.mirror, 'utf8'), s.patched);
    assert.equal((await prisma.testResult.findMany({ where: { runId: s.verifyId } })).length, 1);
  });
  await fs.writeFile(path.join(root, 'cases.json'), JSON.stringify(entries.map(s => ({ name: s.name, projectId: project.id, testCaseId: s.tc.id, originalRunId: s.run.id, attemptId: s.attempt.id, verificationRunId: s.verifyId, primary: s.primary, mirror: s.mirror })), null, 2));
});
