import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from './operator-harness.mjs';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const policy = loadTs('apps/api/src/ai/core/repair-policy.ts', { diff: require('diff'), typescript: require('typescript'), '@testmind/core/framework': { DEFAULT_FRAMEWORK_ID: 'playwright-ts' } });
const objective = loadTs('apps/api/src/lib/failure-intel.ts', { '../runner/dev-agent-objective.js': loadTs('apps/api/src/runner/dev-agent-objective.ts', { typescript: require('typescript') }) });
const safety = loadTs('apps/api/src/ai/core/repair-safety.ts', { typescript: require('typescript'), './repair-policy.js': policy, '../../lib/failure-intel.js': objective });
const configuration = loadTs('apps/api/src/ai/core/policy.ts');
const original = `import { test,expect } from '@playwright/test'; test('fixture', async ({page}) => { await page.goto('/'); await expect(page.locator('#old')).toBeVisible(); });`;
function harness({ rewrite = original.replace('#old', '#new'), operations, decline = false } = {}) {
  let aiCalls = 0, probeCalls = 0;
  const executor = loadTs('apps/api/src/ai/core/repair-executor.ts', {
    '@testmind/core/framework': { DEFAULT_FRAMEWORK_ID: 'playwright-ts' }, './policy.js': configuration,
    './repair-policy.js': { ...policy, withTimeout: promise => promise }, './repair-safety.js': safety,
    './repair-verification-target.js': { authorizeRepairTarget: async () => {} },
    './live-selector-probe-rule.js': { tryLiveSelectorProbeRepair: async () => { probeCalls++; return decline ? null : { kind: 'rule', patchedSpec: rewrite }; } },
    '../../runner/llm.js': { requestSpecPatchOps: async () => { aiCalls++; return { operations, summary: 'synthetic', raw: '{}' }; }, requestSpecHeal: async () => { aiCalls++; return { updatedSpec: rewrite, summary: 'synthetic', raw: '{}' }; } },
  });
  const context = { job: { adapterId: 'playwright-ts', baseUrl: 'http://127.0.0.1:47811' }, scope: { projectId: 'fixture' }, specContent: original, repoRelativePath: 'fixture.spec.ts', evidence: { artifacts: [], failureClasses: [] }, failure: { testTitle: 'fixture' } };
  const config = { ...configuration.readSelfHealPolicy({}).repair, structuredPatch: false };
  return { executor, context, config, get aiCalls() { return aiCalls; }, get probeCalls() { return probeCalls; }, run: (extra = {}) => executor.executeRepairAttempt({ context, projectId: 'fixture', config, ...extra }) };
}
test('AI locator-only proposal passes the shared contract', async () => { const h = harness(); assert.equal((await h.run()).kind, 'llm'); assert.equal(h.aiCalls, 1); });
test('AI assertion weakening is terminal, not a second rewrite attempt', async () => { const h = harness({ rewrite: original.replace('toBeVisible()', 'toBeHidden()') }); await assert.rejects(h.run(), /Repair safety declined/); assert.equal(h.aiCalls, 1); });
test('AI inventing input data is rejected', async () => { const h = harness({ rewrite: original.replace('await expect', "await page.locator('#name').fill('invented'); await expect") }); await assert.rejects(h.run(), /test input/); assert.equal(h.aiCalls, 1); });
test('invalid structured operations cannot fall through to full rewrite', async () => { const h = harness({ operations: [{ type: 'delete_all_assertions' }] }); h.config.structuredPatch = true; await assert.rejects(h.run(), /Structured patch validation failed/); assert.equal(h.aiCalls, 1); });
test('live-probe safety decline never falls through to AI', async () => { const h = harness({ decline: true }); h.context.evidence.failureClasses = ['missing_locator_comment']; await assert.rejects(h.run({ liveProbe: { enabled: true } }), /alternative repair strategies are not authorized/); assert.equal(h.probeCalls, 1); assert.equal(h.aiCalls, 0); });
test('unsafe live-probe proposal cannot fall through to AI', async () => { const h = harness({ rewrite: original.replace('toBeVisible()', 'toBeHidden()') }); await assert.rejects(h.run({ liveProbe: { enabled: true } }), /Repair safety declined/); assert.equal(h.aiCalls, 0); });
test('ambiguous deterministic selector is terminal rather than arbitrary first-match or AI fallback', async () => { const h = harness(); h.context.failure.message = 'strict mode violation: resolved to 2 elements'; await assert.rejects(h.run(), /Ambiguous locator/); assert.equal(h.aiCalls, 0); });
test('non-Playwright proposals fail closed until a staged verifier exists', async () => { const h = harness(); await assert.rejects(h.run({ adapterId: 'cucumber-js' }), /Playwright specifications only/); });
