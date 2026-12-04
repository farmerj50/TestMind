import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { publishVerifiedFiles, recoverRepairPublication, assertNoRepairPublication } from './repair-publication.js';

async function fixture(t: any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-publish-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const primary = path.join(root, 'a.spec.ts'), mirror = path.join(root, 'b.spec.ts');
  const stage = path.join(root, 'stage'); await fs.mkdir(stage);
  const stagedPath = path.join(stage, 'a.spec.ts');
  await fs.writeFile(primary, 'original'); await fs.writeFile(mirror, 'original'); await fs.writeFile(stagedPath, 'verified');
  return { root, stage, primary, mirror, input: { primary, mirrors: [mirror], stagedPath, originalSpec: 'original', patchedSpec: 'verified' } };
}
test('partial rename failure restores every owned file and retains journal/source', async t => {
  const s = await fixture(t);
  const result = await publishVerifiedFiles(s.input, { afterRename: async () => { throw new Error('synthetic rename failure'); } });
  assert.equal(result.ok, false);
  for (const f of [s.primary, s.mirror]) assert.equal(await fs.readFile(f, 'utf8'), 'original');
  assert.equal(JSON.parse(await fs.readFile(path.join(s.stage, 'publication.json'), 'utf8')).state, 'recovered');
  assert.equal(await fs.readFile(s.input.stagedPath, 'utf8'), 'verified');
  await recoverRepairPublication(s.stage); // idempotent
});
test('actual publisher process exit after first rename: reader recovers all files before execution', async t => {
  const s = await fixture(t);
  const code = `import {publishVerifiedFiles} from ${JSON.stringify(new URL('./repair-publication.ts', import.meta.url).href)}; await publishVerifiedFiles(JSON.parse(process.env.REPAIR_TEST_INPUT), {afterRename:async()=>process.exit(71)});`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: { ...process.env, REPAIR_TEST_INPUT: JSON.stringify(s.input) }, windowsHide: true, stdio: 'pipe' });
  let stderr = ''; child.stderr.on('data', d => stderr += d);
  const [exitCode] = await once(child, 'exit'); assert.equal(exitCode, 71, stderr);
  assert.equal(await fs.readFile(s.primary, 'utf8'), 'verified'); assert.equal(await fs.readFile(s.mirror, 'utf8'), 'original');
  await assertNoRepairPublication(s.primary);
  for (const f of [s.primary, s.mirror]) { assert.equal(await fs.readFile(f, 'utf8'), 'original'); await assertNoRepairPublication(f); }
});
test('committed publication can replay after DB acknowledgment failure without repatching', async t => {
  const s = await fixture(t);
  assert.equal((await publishVerifiedFiles(s.input)).ok, true);
  assert.equal((await publishVerifiedFiles(s.input)).ok, true);
  await recoverRepairPublication(s.stage);
  for (const f of [s.primary, s.mirror]) assert.equal(await fs.readFile(f, 'utf8'), 'verified');
});
test('recovery never overwrites an intervening edit; ambiguous publication stays blocked', async t => {
  const s = await fixture(t);
  const result = await publishVerifiedFiles(s.input, { afterRename: async () => { await fs.writeFile(s.primary, 'human edit'); throw new Error('fault'); } });
  assert.equal(result.ok, false); assert.match((result as any).reason, /requires recovery/);
  await assert.rejects(recoverRepairPublication(s.stage), /active file changed/);
  assert.equal(await fs.readFile(s.primary, 'utf8'), 'human edit');
  await assert.rejects(assertNoRepairPublication(s.primary), /live process/);
});
test('a competing publication lock is never removed or overwritten', async t => {
  const s = await fixture(t);
  await fs.writeFile(s.mirror + '.tm-repair-lock', 'another-publication');
  assert.equal((await publishVerifiedFiles(s.input)).ok, false);
  assert.equal(await fs.readFile(s.mirror + '.tm-repair-lock', 'utf8'), 'another-publication');
  for (const f of [s.primary, s.mirror]) assert.equal(await fs.readFile(f, 'utf8'), 'original');
});
