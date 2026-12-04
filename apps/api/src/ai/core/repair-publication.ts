import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import os from 'node:os';

const JOURNAL = 'publication.json';
type Journal = { files: string[]; original: string; patched: string; state: 'prepared' | 'committed' | 'recovered'; pid: number; host: string };
async function durable(file: string, text: string, exclusive = false) {
  const handle = await fs.open(file, exclusive ? 'wx' : 'w', 0o600);
  try { await handle.writeFile(text, 'utf8'); await handle.sync(); } finally { await handle.close(); }
}
async function replace(file: string, text: string) {
  const temp = file + `.tm-repair-${randomBytes(8).toString('hex')}`;
  await durable(temp, text, true);
  try { await fs.rename(temp, file); } finally { await fs.rm(temp, { force: true }); }
}
const lockFor = (file: string) => file + '.tm-repair-lock';

/** Recovery is compare-and-restore: never overwrite an intervening human edit. */
export async function recoverRepairPublication(stageDir: string, orphanOnly = false): Promise<boolean> {
  const journalPath = path.join(stageDir, JOURNAL);
  const raw = await fs.readFile(journalPath, 'utf8').catch(() => null);
  if (!raw) return false;
  const journal = JSON.parse(raw) as Journal;
  if (!Array.isArray(journal.files) || !journal.files.length || typeof journal.original !== 'string' || typeof journal.patched !== 'string') throw new Error('Invalid repair publication journal');
  if (orphanOnly && journal.state === 'prepared') {
    if (journal.host !== os.hostname()) throw new Error('Publication owner is on another host; recovery requires review');
    let alive = false;
    try { process.kill(journal.pid, 0); alive = true; } catch (err: any) { if (err.code !== 'ESRCH') throw err; }
    if (alive) throw new Error('Repair publication is still owned by a live process');
  }
  for (const file of journal.files) {
    const lock = await fs.readFile(lockFor(file), 'utf8').catch(() => null);
    if (lock !== null && lock !== journalPath) throw new Error('Repair publication recovery lock mismatch');
    const current = await fs.readFile(file, 'utf8');
    if (journal.state === 'committed') {
      if (current !== journal.patched) throw new Error('Committed repair changed; recovery requires review');
    } else if (current === journal.patched && lock === journalPath) await replace(file, journal.original);
    else if (current !== journal.original) throw new Error('Repair publication recovery requires review: active file changed');
  }
  // Preserve the journal as evidence. Recovery is repeatable even after a partial rollback.
  if (journal.state !== 'committed') await replace(journalPath, JSON.stringify({ ...journal, state: 'recovered' }));
  for (const file of journal.files) {
    if (await fs.readFile(lockFor(file), 'utf8').catch(() => null) === journalPath) await fs.rm(lockFor(file), { force: true });
  }
  return true;
}

export async function assertNoRepairPublication(file: string) {
  if (await fs.stat(file).then(s => s.isDirectory(), () => false)) {
    for (const entry of await fs.readdir(file, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') await assertNoRepairPublication(path.join(file, entry.name));
      else if (entry.isFile() && entry.name.endsWith('.tm-repair-lock')) await assertNoRepairPublication(path.join(file, entry.name.slice(0, -'.tm-repair-lock'.length)));
    }
    return;
  }
  const journalPath = await fs.readFile(lockFor(file), 'utf8').catch(() => null);
  if (!journalPath) return;
  await recoverRepairPublication(path.dirname(journalPath), true);
  if (await fs.stat(lockFor(file)).then(() => true, () => false)) throw new Error('Repair publication is pending recovery; execution is blocked');
}

/** Durable undo journal + exclusive per-file locks, not a claim of multi-file atomic rename. */
export async function publishVerifiedFiles(input: {
  primary: string; mirrors: string[]; originalSpec: string; patchedSpec: string; stagedPath: string;
}, hooks: { afterRename?: (index: number) => Promise<void> } = {}): Promise<{ ok: true; files: string[] } | { ok: false; reason: string }> {
  const stageDir = path.dirname(input.stagedPath), journalPath = path.join(stageDir, JOURNAL);
  if (await fs.readFile(input.stagedPath, 'utf8').catch(() => null) !== input.patchedSpec) return { ok: false, reason: 'staged spec differs from the verified proposal' };
  const files: string[] = [], locks: string[] = [];
  let journalWritten = false;
  try {
    const prior = await fs.readFile(journalPath, 'utf8').catch(() => null);
    if (prior) {
      const journal = JSON.parse(prior) as Journal;
      if (journal.state !== 'committed' || journal.original !== input.originalSpec || journal.patched !== input.patchedSpec ||
          JSON.stringify(journal.files) !== JSON.stringify([...new Set([input.primary, ...input.mirrors].map(f => path.resolve(f)))].sort())) {
        throw new Error('Existing publication journal requires recovery/review');
      }
      await recoverRepairPublication(stageDir, true);
      return { ok: true, files: journal.files };
    }
    for (const file of [...new Set([input.primary, ...input.mirrors].map(f => path.resolve(f)))].sort()) {
      const current = await fs.readFile(file, 'utf8').catch(() => null);
      if (current === null && file !== path.resolve(input.primary)) continue;
      if (current !== input.originalSpec) throw new Error(`${path.basename(file)} changed since the repair was proposed`);
      // Resolve symlinks before locking, and refuse aliases that could cross an ownership boundary.
      const canonical = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
      if (canonical(path.resolve(await fs.realpath(file))) !== canonical(file)) throw new Error('Repair publication target is a filesystem alias');
      files.push(file);
    }
    const journal: Journal = { files, original: input.originalSpec, patched: input.patchedSpec, state: 'prepared', pid: process.pid, host: os.hostname() };
    // Persist intent before acquiring ANY lock: a crash can never leave an unjournaled lock.
    await durable(journalPath, JSON.stringify(journal), true);
    journalWritten = true;
    for (const file of files) { await durable(lockFor(file), journalPath, true); locks.push(file); }
    for (const [i, file] of files.entries()) {
      if (await fs.readFile(file, 'utf8') !== input.originalSpec) throw new Error('Active spec changed during publication');
      await replace(file, input.patchedSpec);
      await hooks.afterRename?.(i); // deterministic fault injection, never supplied by a job payload
    }
    await replace(journalPath, JSON.stringify({ ...journal, state: 'committed' }));
    for (const file of locks) await fs.rm(lockFor(file), { force: true });
    return { ok: true, files };
  } catch (err) {
    if (journalWritten) {
      try { await recoverRepairPublication(stageDir); }
      catch (recovery) { return { ok: false, reason: `publication requires recovery: ${String(recovery)}` }; }
    } else for (const file of locks) await fs.rm(lockFor(file), { force: true });
    return { ok: false, reason: `publication refused or recovered: ${String(err)}` };
  }
}
