import test from 'node:test';
import assert from 'node:assert/strict';
import { assertRepairSafety, repairRequiresApproval, validateInputsPreserved } from './repair-safety.js';

const spec = `import {test, expect} from '@playwright/test';
test('negative data', async ({page}) => {
 const bad = 'not-an-email';
 await page.goto('/');
 await page.locator('#email').fill(bad, {timeout: 100});
 await expect(page.locator('#message')).toHaveText('Invalid email');
});`;
test('locator-only changes preserve negative inputs, options, and assertions', () => assert.doesNotThrow(() => assertRepairSafety(spec, spec.replace('#message', '#error'))));
for (const [name, change] of [
  ['changed assertion', (s: string) => s.replace('Invalid email', 'Success')],
  ['removed assertion', (s: string) => s.replace(/ await expect.*\n/, '')],
  ['invented input', (s: string) => s.replace('fill(bad,', "fill('invented@example.test',")],
  ['changed negative binding', (s: string) => s.replace('not-an-email', 'valid@example.test')],
  ['added assignment', (s: string) => s.replace(' await page.goto', " bad = 'new';\n await page.goto")],
  ['skip', (s: string) => s.replace("test('negative", "test.skip('negative")],
  ['swallowed assertion', (s: string) => s.replace(' await expect', ' try { await expect').replace("toHaveText('Invalid email');", "toHaveText('Invalid email'); } catch {}")],
  ['opaque new action', (s: string) => s.replace(' await expect', ' await arbitrarySideEffect();\n await expect')],
  ['removed original action', (s: string) => s.replace(" await page.goto('/');\n", '')],
  ['new loop', (s: string) => s.replace(' await expect', ' for (;;) {}\n await expect')],
] as const) test(`mandatory contract rejects ${name}`, () => assert.throws(() => assertRepairSafety(spec, change(spec)), /Repair safety declined/));
test('input options cannot hide a changed value in the last argument', () => {
  const before = `await page.locator('#x').fill('negative', {timeout: 100});`;
  assert.ok(validateInputsPreserved(before, before.replace('negative', 'positive')));
});
test('existing state-changing actions still require new execution approval', () => assert.equal(repairRequiresApproval(spec, spec.replace('#message', '#error')), true));
test('same-count changed click target is a side effect, not an automatic authorization', () => assert.equal(repairRequiresApproval("await page.locator('#save').click();", "await page.locator('#delete').click();"), true));
test('semantic text asserted through a locator cannot change under the guise of selector repair', () => {
  const before = `import {test,expect} from '@playwright/test'; test('x',async ({page})=>{ await expect(page.getByText('Email')).toBeVisible(); });`;
  assert.throws(() => assertRepairSafety(before, before.replace('Email', 'Password')), /stopped asserting "email"/);
});
test('new click may be proposed but cannot be executed without approval', () => {
  const before = `import {test,expect} from '@playwright/test'; test('x',async ({page})=>{ await expect(page.locator('#x')).toBeVisible(); });`;
  const after = before.replace(' await expect', " await page.locator('#save').click(); await expect");
  assert.doesNotThrow(() => assertRepairSafety(before, after)); assert.equal(repairRequiresApproval(before, after), true);
});

test('direct page action selectors can change without changing actions or inputs', () => {
  const before = `import {test} from '@playwright/test'; test('x',async ({page})=>{
    await page.fill('#email', 'not-an-email');
    await page.click('#submit');
  });`;
  const after = before.replace('#email', '[name="email"]').replace('#submit', 'button[type="submit"]');
  assert.doesNotThrow(() => assertRepairSafety(before, after));
});

test('direct page fill can become locator fill while preserving the input', () => {
  const before = `import {test} from '@playwright/test'; test('x',async ({page})=>{
    await page.fill('#email', 'not-an-email');
  });`;
  const after = before.replace("page.fill('#email', 'not-an-email')", "page.locator('[name=\"email\"]').fill('not-an-email')");
  assert.doesNotThrow(() => assertRepairSafety(before, after));
});

test('direct hover and focus selectors can change but the actions cannot be removed', () => {
  const before = `import {test} from '@playwright/test'; test('x',async ({page})=>{
    await page.hover('#menu');
    await page.focus('#search');
  });`;
  const after = before.replace('#menu', '[data-menu]').replace('#search', '[name="search"]');
  assert.doesNotThrow(() => assertRepairSafety(before, after));
  assert.throws(() => assertRepairSafety(before, after.replace("    await page.hover('[data-menu]');\n", '')), /Repair safety declined/);
});

test('generated click placeholder can become a locator click but still requires approval', () => {
  const before = `import {test} from '@playwright/test'; test('x',async ({page})=>{
    await Promise.reject(new Error('{"code":"GENERATED_LOCATOR_MISSING","action":"click"}'));
  });`;
  const after = before.replace(
    `Promise.reject(new Error('{"code":"GENERATED_LOCATOR_MISSING","action":"click"}'))`,
    `page.locator('button[type="submit"]').click()`,
  );
  assert.doesNotThrow(() => assertRepairSafety(before, after));
  assert.equal(repairRequiresApproval(before, after), true);
});

for (const [name, before, after] of [
  [
    'fill placeholder resolved with an invented value',
    `await Promise.reject(new Error('{"code":"GENERATED_LOCATOR_MISSING","action":"fill"}'));`,
    `await page.locator('#email').fill('invented@example.test');`,
  ],
  [
    'click placeholder changed to fill',
    `await Promise.reject(new Error('{"code":"GENERATED_LOCATOR_MISSING","action":"click"}'));`,
    `await page.locator('#email').fill('invented@example.test');`,
  ],
  ['click changed to double click', `await page.click('#save');`, `await page.dblclick('#save');`],
  ['input changed while moving to locator style', `await page.fill('#email', 'negative');`, `await page.locator('[name="email"]').fill('positive');`],
  ['press key changed', `await page.press('#search', 'Enter');`, `await page.press('[name="search"]', 'Escape');`],
  ['navigation target changed', `await page.goto('/login');`, `await page.goto('/admin');`],
  [
    'click placeholder changed to page evaluation',
    `await Promise.reject(new Error('{"code":"GENERATED_LOCATOR_MISSING","action":"click"}'));`,
    `await page.evaluate(() => document.querySelector('button')?.click());`,
  ],
] as const) {
  test(`repair contract rejects ${name}`, () => {
    const wrap = (body: string) => `import {test} from '@playwright/test'; test('x',async ({page})=>{ ${body} });`;
    assert.throws(() => assertRepairSafety(wrap(before), wrap(after)), /Repair safety declined/);
  });
}
