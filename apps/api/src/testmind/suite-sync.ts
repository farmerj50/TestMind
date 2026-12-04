// Generated -> curated suite synchronization with dependency closure.
//
// A spec is not self-contained: Autonomous QE specs import ./fixtures and ./pages/*.page, and any
// generated spec may import local helpers. Copying only *.spec.ts left curated suites failing with
// "Cannot find module './fixtures'". The sync therefore copies every spec's relative-import closure
// (at the same relative paths, so imports keep resolving), and the same resolver powers a
// pre-execution check that reports unresolved local imports before Playwright is started.
//
// User modifications are never overwritten unless the caller chose an overwriting mode:
//   replaceSuite      - destination is rebuilt from the source (explicit, destructive by design)
//   overwriteMatches  - specs/dependencies that already exist are overwritten; new specs are skipped
//   addMissing        - nothing existing is overwritten; differing files are reported as conflicts
// In every mode a dependency required by a spec in the destination is added when it is missing.
import fs from "node:fs";
import path from "node:path";
import { globby } from "globby";

export type SyncMode = "replaceSuite" | "overwriteMatches" | "addMissing";
export type MissingImport = { file: string; specifier: string };
export type SuiteSyncPlan = {
  copy: Array<{ rel: string; role: "spec" | "dependency" | "manifest"; overwrite: boolean }>;
  skipped: Array<{ rel: string; reason: string }>;
  conflicts: Array<{ rel: string; reason: string }>;
  /** Imports a spec needs that the SOURCE itself cannot provide. */
  unresolvedInSource: MissingImport[];
};

const IMPORT_RES = [
  /\bimport\s+(?:type\s+)?(?:[\w*\s{},$]+\s+from\s+)?["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"];
const INDEX_FILES = ["index.ts", "index.tsx", "index.js", "index.mjs"];
const MAX_FILES = 3000;

const posix = (p: string) => p.split(path.sep).join("/");
const within = (root: string, abs: string) => { const rel = path.relative(root, abs); return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel); };

/** Relative (./ ../) module specifiers a source file imports. Bare packages are not local dependencies. */
export function localImportSpecifiers(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const out = new Set<string>();
  for (const re of IMPORT_RES) for (const m of stripped.matchAll(re)) if (m[1].startsWith("./") || m[1].startsWith("../")) out.add(m[1]);
  return [...out];
}

/** Resolves a relative specifier the way TS/Node module resolution would, or null. */
export function resolveLocalImport(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [...RESOLVE_EXTS.map((e) => base + e), ...INDEX_FILES.map((i) => path.join(base, i))];
  // "./x.js" written for ESM may point at x.ts on disk.
  if (/\.(m|c)?js$/.test(base)) candidates.push(base.replace(/\.(m|c)?js$/, ".ts"));
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

/** Every local file a set of entry files transitively imports (within root), plus what failed to resolve. */
export function dependencyClosure(root: string, entries: string[]): { files: string[]; unresolved: MissingImport[] } {
  const seen = new Set<string>();
  const files: string[] = [];
  const unresolved: MissingImport[] = [];
  const stack = [...entries];
  while (stack.length && seen.size < MAX_FILES) {
    const abs = stack.pop()!;
    if (seen.has(abs)) continue;
    seen.add(abs);
    let text = "";
    try { text = fs.readFileSync(abs, "utf8"); } catch { continue; }
    if (/\.json$/.test(abs)) continue;
    for (const spec of localImportSpecifiers(text)) {
      const dep = resolveLocalImport(abs, spec);
      if (!dep || !within(root, dep)) { unresolved.push({ file: posix(path.relative(root, abs)), specifier: spec }); continue; }
      if (!seen.has(dep)) { files.push(dep); stack.push(dep); }
    }
  }
  return { files: [...new Set(files)], unresolved };
}

const sameContent = (a: string, b: string) => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };

export async function planSuiteSync(opts: { sourceRoot: string; destRoot: string; specGlobs: string[]; manifestGlobs?: string[]; mode: SyncMode }): Promise<SuiteSyncPlan> {
  const { sourceRoot, destRoot, mode } = opts;
  const plan: SuiteSyncPlan = { copy: [], skipped: [], conflicts: [], unresolvedInSource: [] };
  const sourceSpecs = (await globby(opts.specGlobs, { cwd: sourceRoot, dot: false, onlyFiles: true })).map(posix);
  const destSpecs = new Set(mode === "replaceSuite" || !fs.existsSync(destRoot) ? [] : (await globby(opts.specGlobs, { cwd: destRoot, dot: false, onlyFiles: true })).map(posix));
  const destHasFiles = destSpecs.size > 0;
  const planned = new Map<string, SuiteSyncPlan["copy"][number]>();

  const consider = (rel: string, role: SuiteSyncPlan["copy"][number]["role"]) => {
    if (planned.has(rel)) return;
    const src = path.resolve(sourceRoot, rel);
    const dest = path.resolve(destRoot, rel);
    if (!within(sourceRoot, src) || !within(destRoot, dest)) { plan.skipped.push({ rel, reason: "outside suite root" }); return; }
    const exists = mode !== "replaceSuite" && fs.existsSync(dest);
    if (exists && sameContent(src, dest)) return; // already in sync: idempotent
    if (role === "spec") {
      if (mode === "overwriteMatches" && destHasFiles && !exists) { plan.skipped.push({ rel, reason: "new spec (overwriteMatches only updates existing specs)" }); return; }
      if (mode === "addMissing" && exists) { plan.skipped.push({ rel, reason: "exists in suite (addMissing never overwrites)" }); return; }
    } else if (exists && mode === "addMissing") {
      plan.conflicts.push({ rel, reason: "dependency differs from generated version; kept the suite's copy (choose overwriteMatches to update it)" });
      return;
    }
    planned.set(rel, { rel, role, overwrite: exists });
  };

  for (const rel of sourceSpecs) consider(rel, "spec");
  // Dependencies of every spec that will be in the suite afterwards - including specs already
  // there - so a suite missing its fixtures is repaired by a plain re-sync.
  const specsInSuite = new Set([...destSpecs, ...[...planned.values()].filter((c) => c.role === "spec").map((c) => c.rel)]);
  const entries = [...specsInSuite].map((rel) => path.resolve(sourceRoot, rel)).filter((abs) => fs.existsSync(abs));
  const closure = dependencyClosure(sourceRoot, entries);
  plan.unresolvedInSource = closure.unresolved;
  for (const abs of closure.files) consider(posix(path.relative(sourceRoot, abs)), "dependency");
  for (const rel of (opts.manifestGlobs?.length ? await globby(opts.manifestGlobs, { cwd: sourceRoot, onlyFiles: true }) : []).map(posix)) consider(rel, "manifest");
  plan.copy = [...planned.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  return plan;
}

export async function applySuiteSync(plan: SuiteSyncPlan, sourceRoot: string, destRoot: string): Promise<string[]> {
  const copied: string[] = [];
  for (const c of plan.copy) {
    const src = path.resolve(sourceRoot, c.rel);
    const dest = path.resolve(destRoot, c.rel);
    if (!within(sourceRoot, src) || !within(destRoot, dest)) continue;
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(src, dest);
    copied.push(c.rel);
  }
  return copied;
}

/**
 * Pre-execution check: relative imports of the spec files under `target` (a directory or one
 * spec) that do not resolve to a file. Empty when the suite is runnable as far as local modules go.
 */
export async function findMissingLocalImports(target: string, specGlobs = ["**/*.spec.{ts,tsx,js,mjs,cjs}", "**/*.test.{ts,tsx,js,mjs,cjs}"]): Promise<MissingImport[]> {
  let stat: fs.Stats;
  try { stat = fs.statSync(target); } catch { return []; }
  const root = stat.isDirectory() ? target : path.dirname(target);
  const specs = stat.isDirectory()
    ? (await globby(specGlobs, { cwd: target, absolute: true, onlyFiles: true, ignore: ["**/node_modules/**"] })).slice(0, MAX_FILES).map((p) => path.resolve(p))
    : [target];
  const missing: MissingImport[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    let text = "";
    try { text = fs.readFileSync(spec, "utf8"); } catch { continue; }
    for (const s of localImportSpecifiers(text)) {
      if (resolveLocalImport(spec, s)) continue;
      const key = `${spec}::${s}`;
      if (seen.has(key)) continue;
      seen.add(key);
      missing.push({ file: posix(path.relative(root, spec)) || path.basename(spec), specifier: s });
    }
  }
  return missing;
}

export function describeMissingImports(missing: MissingImport[]): string {
  const shown = missing.slice(0, 10).map((m) => `${m.file} imports '${m.specifier}'`).join("; ");
  return `Missing test dependency: ${missing.length} local import(s) do not resolve (${shown}${missing.length > 10 ? "; ..." : ""}). The suite is incomplete - re-sync it from its generated source; the tests themselves were not changed.`;
}
