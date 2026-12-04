// apps/api/src/testmind/routes.ts
import { parseSuiteCases, hasSuiteCases } from "./suite-cases.js";
import type { FastifyInstance, FastifyReply } from 'fastify';
import path from 'path';
import fs from 'fs';
import { globby } from "globby";
import archiver from "archiver";
import { getAuth } from "@clerk/fastify";
import { prisma } from "../prisma.js";
import { DEFAULT_FRAMEWORK_ID, FRAMEWORK_IDS } from "@testmind/core/framework";
import { getFrameworkDefinition } from "@testmind/core/framework-registry";


// IMPORTANT: ESM-friendly import with .js extension, and both are named exports
import { generateAndWrite, runAdapter } from './service.js';
import { adapterDir, adapterProjectDir, listGeneratedSpecFiles } from './generated-files.js';
import {
  CURATED_ROOT,
  readCuratedManifest,
  writeCuratedManifest,
  slugify,
  ensureWithin,
  getCuratedProject,
} from "./curated-store.js";
import { GENERATED_ROOT } from "../lib/storageRoots.js";
import { readExportSource, sourceBundleFiles, assertSourceExportConfidential } from '../lib/source-export.js';
import { artifactSecurityResponse, artifactIdSafe, projectArtifactSecrets } from '../lib/artifact-service.js';
import { logicalProjectIdFromGeneratedPath } from './generated-suite-access.js';
import { planSuiteSync, applySuiteSync, findMissingLocalImports } from './suite-sync.js';
import { admitAndPublish } from '../lib/licensing/admission.js';
import { EntitlementError } from '../lib/licensing/mode.js';

type GenerateCommon = {
  repoPath?: string;
  baseUrl?: string;
  adapterId?: string;
  maxRoutes?: number;
  include?: string;      // comma-separated or single glob, e.g. "/*" or "/pricing,/contact"
  exclude?: string;      // comma-separated or single glob, e.g. "/admin*,/reset*"
  authEmail?: string;    // optional test user email
  authPassword?: string; // optional test user password
  projectId?: string;    // optional project id for scoped generated outputs
};

type GenerateBody = GenerateCommon;
type GenerateQuery = GenerateCommon;
type RunQuery = { baseUrl?: string; adapterId?: string; projectId?: string };

// Treat the monorepo root as two levels up from apps/api by default.
const REPO_ROOT = process.env.TM_LOCAL_REPO_ROOT
  ? path.resolve(process.env.TM_LOCAL_REPO_ROOT)
  : path.resolve(process.cwd(), '..', '..');
const LEGACY_CURATED_ROOT = path.resolve(REPO_ROOT, "apps", "api", "testmind-curated");

// If project ids are user-scoped (e.g., playwright-ts-user_xxx), strip the user suffix to resolve paths.
const stripUserSuffix = (projectId: string) => {
  const m = projectId.match(/^(.*)-(user_[A-Za-z0-9]+)$/);
  return m ? m[1] : projectId;
};
const extractUserSuffix = (projectId: string) => {
  const m = projectId.match(/^(.*)-(user_[A-Za-z0-9]+)$/);
  return m ? m[2] : null;
  };

type CuratedManifest = ReturnType<typeof readCuratedManifest>;

type CuratedSuiteWithOwner = {
  id: string;
  name: string;
  rootRel: string;
  projectId: string;
  ownerId: string;
};

async function listSpecProjectsForUser(userId: string) {
  const adapters = [...FRAMEWORK_IDS];
  const generated = adapters
    .map((a) => ({
      id: `${a}-${userId}`,
      name: `Generated (${a})`,
      type: "generated" as const,
      dir: path.join(GENERATED_ROOT, `${a}-${userId}`),
      legacyDir: path.join(GENERATED_ROOT, a),
    }))
    .map((item) => {
      const { dir, legacyDir } = item;
      try {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        const isPlaceholderSpec = (filePath: string) => {
          try {
            const text = fs.readFileSync(filePath, "utf8");
            return text.includes("paste or write your Playwright spec here");
          } catch {
            return false;
          }
        };
        const copyLegacySpecs = () => {
          if (!fs.existsSync(legacyDir)) return;
          const walk = (srcDir: string, relBase = "") => {
            const entries = fs.readdirSync(srcDir, { withFileTypes: true });
            for (const entry of entries) {
              const srcPath = path.join(srcDir, entry.name);
              const relPath = path.join(relBase, entry.name);
              const destPath = path.join(dir, relPath);
              if (entry.isDirectory()) {
                walk(srcPath, relPath);
              } else if (entry.isFile()) {
                if (!/\.(spec|test)\.(t|j)sx?$|\.feature$/i.test(entry.name)) continue;
                const exists = fs.existsSync(destPath);
                if (exists && !isPlaceholderSpec(destPath)) continue;
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                fs.copyFileSync(srcPath, destPath);
              }
            }
          };
          walk(legacyDir);
        };
        // Optionally seed from legacy when explicitly enabled.
        const hasEntries =
          fs.existsSync(dir) &&
          fs.readdirSync(dir, { withFileTypes: true }).some((d) => d.name !== ".DS_Store");
        if (!hasEntries && process.env.TM_SEED_LEGACY_GENERATED === "1") {
          copyLegacySpecs();
        }
      } catch (err) {
        console.warn("[TM] failed to prepare generated suite", { dir, err });
      }
      const { dir: _dir, legacyDir: _legacyDir, ...rest } = item;
      return rest;
    }) as Array<{ id: string; name: string; type: "generated" }>;

  const curated: Array<{ id: string; name: string; type: "curated"; projectId: string }> = [];
  try {
    const suites = await prisma.curatedSuite.findMany({
      where: { project: { ownerId: userId } },
      select: { id: true, name: true, projectId: true },
      orderBy: { updatedAt: "desc" },
    });
    suites.forEach((s) => curated.push({ id: s.id, name: `${s.name} (curated)`, type: "curated", projectId: s.projectId }));
  } catch {
    // ignore curated fetch errors; still return generated
  }

  return [...generated, ...curated];
}

function setSpecLock(projectId: string, relativePath: string, locked: boolean, rootRel?: string, name?: string) {
  const manifest = readCuratedManifest();
  let target = manifest.projects.find((p) => p.id === projectId);
  if (!target && rootRel) {
    target = { id: projectId, name, root: rootRel, locked: [] };
    manifest.projects.push(target);
  }
  if (!target) throw new Error("Project not found");
  target.locked = target.locked ?? [];
  const idx = target.locked.indexOf(relativePath);
  if (locked && idx === -1) {
    target.locked.push(relativePath);
  } else if (!locked && idx !== -1) {
    target.locked.splice(idx, 1);
  }
  writeCuratedManifest(manifest);
  return target;
}

const IS_DEV = process.env.NODE_ENV !== 'production';

function sendError(app: FastifyInstance, reply: FastifyReply, err: unknown, code = 500) {
  const msg = (err as any)?.message ?? String(err);
  const stack = (err as any)?.stack;
  app.log.error(err);
  console.error('[TM] ERROR:', msg);
  if (IS_DEV && stack) console.error(stack);
  return reply.code(code).send({ ok: false, error: msg, ...(IS_DEV ? { stack } : {}) });
}

function assertDirExists(p: string) {
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
    throw new Error(`repoPath missing or not a directory: ${p}`);
  }
}
function assertUrl(u: string) {
  try { new URL(u); } catch { throw new Error(`Invalid baseUrl: ${u}`); }
}
// --- helper: find this project's generated specs directory ---
async function resolveProjectRoot(projectId: string, optionalRoot?: string) {
  const userSuffix = extractUserSuffix(projectId);
  const hasUserSuffix = !!userSuffix;
  const baseId = stripUserSuffix(projectId);
  const hasSpecFiles = (dir: string) => {
    const hasMatch = (name: string) => /\.(spec|test)\.(ts|js|mjs|cjs)$|\.feature$/i.test(name);
    const walk = (current: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (walk(abs)) return true;
        } else if (entry.isFile() && hasMatch(entry.name)) {
          return true;
        }
      }
      return false;
    };
    try {
      return walk(dir);
    } catch {
      return false;
    }
  };
  try {
    const curatedSuite = await prisma.curatedSuite.findUnique({
      where: { id: projectId },
      select: { rootRel: true },
    });
    if (curatedSuite) {
      const abs = path.resolve(CURATED_ROOT, curatedSuite.rootRel);
      if (fs.existsSync(abs)) return abs;
    }
  } catch {
    /* ignore */
  }

  const candidates = hasUserSuffix
    ? [
        optionalRoot ? path.resolve(optionalRoot) : null,
        // user-scoped generated directory (required when suffix present)
        path.join(GENERATED_ROOT, projectId),
        // legacy shared generated roots (recordings live here)
        path.join(REPO_ROOT, "apps", "api", "testmind-generated", baseId),
        path.join(REPO_ROOT, "apps", "web", "testmind-generated", baseId),
        path.join(REPO_ROOT, "testmind-generated", baseId),
        path.join(GENERATED_ROOT, baseId),
      ].filter(Boolean) as string[]
    : ([
        optionalRoot ? path.resolve(optionalRoot) : null,
        path.join(GENERATED_ROOT, baseId),
        path.join(GENERATED_ROOT, baseId, "playwright"),
        // curated fallback (when generated specs are missing)
        path.join(CURATED_ROOT, baseId),
        path.join(CURATED_ROOT, baseId, DEFAULT_FRAMEWORK_ID),
        // monorepo fallbacks (legacy)
        path.join(REPO_ROOT, "apps", "api", "testmind-generated", DEFAULT_FRAMEWORK_ID),
        path.join(REPO_ROOT, "apps", "web", "testmind-generated", DEFAULT_FRAMEWORK_ID),
        path.join(REPO_ROOT, "testmind-generated", DEFAULT_FRAMEWORK_ID),
      ].filter(Boolean) as string[]);

  let firstExisting: string | null = null;
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    if (!firstExisting) firstExisting = p;
    if (hasSpecFiles(p)) return p;
  }
  if (firstExisting) return firstExisting;
  // Fallback: create a home so new projects/users always have a root.
  if (hasUserSuffix) {
    const fallback = path.join(GENERATED_ROOT, projectId);
    try {
      fs.mkdirSync(fallback, { recursive: true });
      return fallback;
    } catch {
      /* ignore */
    }
    throw new Error(`No spec root found for ${projectId}. Checked: ${candidates.join(", ")}, fallback=${fallback}`);
  } else {
    // Non-suffixed IDs: treat as curated; create manifest entry and directory.
    throw new Error(`No spec root found for ${projectId}. Checked: ${candidates.join(", ")}`);
  }
}

function resolveGeneratedRoots(projectId: string, optionalRoot?: string) {
  const baseId = stripUserSuffix(projectId);
  const userSuffix = extractUserSuffix(projectId);
  const userRoot = path.join(GENERATED_ROOT, projectId);
  const resolvedOptional = optionalRoot ? path.resolve(optionalRoot) : null;
  if (resolvedOptional) {
    return fs.existsSync(resolvedOptional) ? [resolvedOptional] : [];
  }
  if (userSuffix) {
    return fs.existsSync(userRoot) ? [userRoot] : [];
  }
  const roots = [
    userRoot,
    path.join(GENERATED_ROOT, baseId),
    path.join(REPO_ROOT, "apps", "api", "testmind-generated", baseId),
    path.join(REPO_ROOT, "apps", "web", "testmind-generated", baseId),
    path.join(REPO_ROOT, "testmind-generated", baseId),
  ];
  const unique = new Set<string>();
  const existing: string[] = [];
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (unique.has(resolved)) continue;
    unique.add(resolved);
    if (fs.existsSync(resolved)) existing.push(resolved);
  }
  return existing;
}

const VISIBLE_SUITE_FILE_GLOBS = [
  "**/*.spec.{ts,js,mjs,cjs}",
  "**/*.test.{ts,js,mjs,cjs}",
  "**/*.feature",
  // Autonomous QE runnable dependencies are part of the generated suite, not hidden runner
  // internals. Keep the scope narrow so reports, traces and credentials never enter Suites.
  "**/qe/fixtures.{ts,js,mjs,cjs}",
  "**/qe/pages/**/*.page.{ts,js,mjs,cjs}",
  "**/qe/qe-manifest.json",
  "**/existing/**/*.{ts,tsx,js,jsx,mjs,cjs,json,feature}",
];

function suiteSyncFileGlobs(adapterId: string) {
  if (getFrameworkDefinition(adapterId).previewMode === "gherkin") {
    return [
      "**/*.feature",
      "steps/**/*.{js,ts,mjs,cjs}",
      "support/**/*.{js,ts,mjs,cjs}",
    ];
  }
  // Support modules (qe/fixtures, qe/pages/*.page, helpers) are not listed here: they are copied
  // as each spec's relative-import closure by planSuiteSync, so nothing a spec imports is missed.
  return ["**/*.spec.{ts,js,mjs,cjs}"];
}

/** Non-imported files that belong with the specs they describe. */
const SUITE_SYNC_MANIFEST_GLOBS = ["**/qe/qe-manifest.json"];

function curatedRootCandidates(curatedSuite: CuratedSuiteWithOwner) {
  const candidates: string[] = [];
  const manifestEntry = getCuratedProject(curatedSuite.id);
  if (manifestEntry?.root) {
    candidates.push(path.resolve(CURATED_ROOT, manifestEntry.root));
    candidates.push(path.resolve(LEGACY_CURATED_ROOT, manifestEntry.root));
  }
  candidates.push(path.resolve(CURATED_ROOT, curatedSuite.rootRel));
  candidates.push(path.resolve(LEGACY_CURATED_ROOT, curatedSuite.rootRel));
  if (curatedSuite.projectId && curatedSuite.name) {
    const slug = slugify(curatedSuite.name);
    candidates.push(path.resolve(CURATED_ROOT, `project-${curatedSuite.projectId}`, slug));
    candidates.push(path.resolve(LEGACY_CURATED_ROOT, `project-${curatedSuite.projectId}`, slug));
  }
  if (curatedSuite.projectId) {
    candidates.push(path.resolve(CURATED_ROOT, `project-${curatedSuite.projectId}`));
    candidates.push(path.resolve(LEGACY_CURATED_ROOT, `project-${curatedSuite.projectId}`));
  }
  candidates.push(path.resolve(CURATED_ROOT, curatedSuite.id));
  candidates.push(path.resolve(LEGACY_CURATED_ROOT, curatedSuite.id));
  candidates.push(path.resolve(REPO_ROOT, "testmind-curated", curatedSuite.rootRel));
  if (curatedSuite.projectId && curatedSuite.name) {
    const slug = slugify(curatedSuite.name);
    candidates.push(path.resolve(REPO_ROOT, "testmind-curated", `project-${curatedSuite.projectId}`, slug));
  }
  if (curatedSuite.projectId) {
    candidates.push(path.resolve(REPO_ROOT, "testmind-curated", `project-${curatedSuite.projectId}`));
  }
  candidates.push(path.resolve(REPO_ROOT, "testmind-curated", curatedSuite.id));
  const unique = new Set<string>();
  return candidates.filter((candidate) => {
    const resolved = path.resolve(candidate);
    if (unique.has(resolved)) return false;
    unique.add(resolved);
    return true;
  });
}

function resolveCuratedRoot(curatedSuite: CuratedSuiteWithOwner, ensure = false) {
  const candidates = curatedRootCandidates(curatedSuite);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  const fallback = candidates[0];
  if (ensure && fallback) {
    fs.mkdirSync(fallback, { recursive: true });
  }
  return fallback;
}

function coercePlaywrightTestSource(
  source: string,
  testName: string,
  isTs: boolean
): { content: string; changed: boolean } {
  // Never rewrite a file that already declares tests (including fixture-extended ones like `qe(...)`).
  const hasTest = /\btest\s*\(/.test(source) || hasSuiteCases("spec.ts", source);
  if (hasTest) return { content: source, changed: false };
  if (!/chromium\.launch/.test(source)) return { content: source, changed: false };

  const header = isTs
    ? "import { test, expect } from '@playwright/test';"
    : "const { test, expect } = require('@playwright/test');";

  const withoutRequire = source.replace(
    /const\s+\{\s*chromium\s*\}\s*=\s*require\(['"]playwright['"]\);\s*\r?\n?/,
    ""
  );
  const withoutWrapper = withoutRequire
    .replace(/\(\s*async\s*\(\)\s*=>\s*\{\s*\r?\n?/, "")
    .replace(/\r?\n?\}\)\(\);\s*$/, "");
  const withoutBrowser = withoutWrapper
    .replace(/const\s+browser\s*=\s*await\s+chromium\.launch\([\s\S]*?\);\s*\r?\n?/, "")
    .replace(/await\s+browser\.close\(\);\s*\r?\n?/, "");
  const indented = withoutBrowser
    .split(/\r?\n/)
    .map((line) => (line ? `  ${line}` : ""))
    .join("\n");
  const safeName = testName || "recorded spec";
  const content =
    `${header}\n\n` +
    `const testName = ${JSON.stringify(safeName)};\n\n` +
    `test(testName, async ({ browser }) => {\n${indented}\n});\n`;
  return { content, changed: true };
}

function findCuratedFile(curatedSuite: CuratedSuiteWithOwner, relPath: string) {
  const candidates = curatedRootCandidates(curatedSuite);
  for (const root of candidates) {
    const abs = path.resolve(root, relPath);
    if (fs.existsSync(abs)) {
      return { root, abs };
    }
  }
  return null;
}

function projectCuratedRoots(projectId: string) {
  const candidates = [
    path.resolve(CURATED_ROOT, `project-${projectId}`),
    path.resolve(CURATED_ROOT, projectId),
    path.resolve(LEGACY_CURATED_ROOT, `project-${projectId}`),
    path.resolve(LEGACY_CURATED_ROOT, projectId),
    path.resolve(REPO_ROOT, "testmind-curated", `project-${projectId}`),
    path.resolve(REPO_ROOT, "testmind-curated", projectId),
  ];
  const unique = new Set<string>();
  return candidates.filter((candidate) => {
    const resolved = path.resolve(candidate);
    if (unique.has(resolved)) return false;
    unique.add(resolved);
    try {
      return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
    } catch {
      return false;
    }
  });
}

// Render a simple HTML form to collect baseUrl and optional knobs
function renderGenerateForm(defaultBaseUrl = ''): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8"/>
    <title>Generate tests</title>
  </head>
  <body style="font-family:system-ui;max-width:720px;margin:40px auto;padding:0 16px">
    <h2>Generate tests</h2>
    <form method="GET" action="/tm/generate" style="display:block;margin-top:16px">
      <label style="display:block;margin:8px 0 4px">Base URL</label>
      <input name="baseUrl" placeholder="https://example.com"
             value="${defaultBaseUrl}"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:12px"></div>
      <label style="display:block;margin:8px 0 4px">Adapter</label>
      <input name="adapterId" value="${DEFAULT_FRAMEWORK_ID}"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:12px"></div>
      <label style="display:block;margin:8px 0 4px">Max Routes (optional)</label>
      <input name="maxRoutes" type="number" placeholder="50"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:12px"></div>
      <label style="display:block;margin:8px 0 4px">Include globs (comma-separated, optional)</label>
      <input name="include" placeholder="/*,/pricing"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:12px"></div>
      <label style="display:block;margin:8px 0 4px">Exclude globs (comma-separated, optional)</label>
      <input name="exclude" placeholder="/admin*,/reset*"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:12px"></div>
      <label style="display:block;margin:8px 0 4px">Auth Email (optional)</label>
      <input name="authEmail" placeholder="test-user@example.com"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:12px"></div>
      <label style="display:block;margin:8px 0 4px">Auth Password (optional)</label>
      <input name="authPassword" type="password" placeholder="â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢"
             style="width:100%;padding:8px;border:1px solid #ccc;border-radius:6px"/>

      <div style="height:16px"></div>
      <button type="submit" style="padding:8px 12px;border:0;background:#111;color:#fff;border-radius:6px">
        Generate
      </button>
    </form>
  </body>
</html>`;
}

export default async function testmindRoutes(app: FastifyInstance): Promise<void> {
  app.log.info({ GENERATED_ROOT }, '[TM] using generated output root');
  const webGeneratedRoot = path.join(REPO_ROOT, "apps", "web", "testmind-generated");

  async function mirrorGeneratedToWeb(
    repoPath: string,
    adapterId: string,
    userId: string,
    projectId: string | undefined,
    outRoot: string
  ) {
    const webRoot = path.resolve(repoPath, "apps", "web", "testmind-generated");
    const dest = projectId
      ? path.join(webRoot, `${adapterId}-${userId}`, projectId)
      : path.join(webRoot, `${adapterId}-${userId}`);
    const outResolved = path.resolve(outRoot);
    const destResolved = path.resolve(dest);
    if (outResolved.startsWith(webRoot)) return;
    await fs.promises.rm(destResolved, { recursive: true, force: true }).catch(() => {});
    await fs.promises.mkdir(path.dirname(destResolved), { recursive: true });
    await fs.promises.cp(outResolved, destResolved, { recursive: true });
  }

  function resolveGeneratedSource(
    adapterId: string,
    userId: string,
    projectId: string | undefined
  ) {
    const userFolder = `${adapterId}-${userId}`;
    const roots = [
      GENERATED_ROOT,
      webGeneratedRoot,
      path.join(REPO_ROOT, "apps", "api", "testmind-generated"),
      path.join(REPO_ROOT, "testmind-generated"),
    ];
    for (const root of roots) {
      const direct = projectId ? path.join(root, userFolder, projectId) : null;
      if (direct && fs.existsSync(direct)) return direct;
      const parent = path.join(root, userFolder);
      if (fs.existsSync(parent)) {
        if (projectId) {
          const nested = path.join(parent, projectId);
          if (fs.existsSync(nested)) return nested;
          // Do NOT fall back to the parent folder when projectId is specified —
          // that would pull in generated specs from all other projects.
          continue;
        }
        return parent;
      }
    }
    return null;
  }

  // ----------------------------------------------------------------------------
  // GET /tm/generate  (shows form if no baseUrl; runs generation if baseUrl given)
  // ----------------------------------------------------------------------------
  app.get<{ Querystring: GenerateQuery }>('/generate', async (req, reply) => {
    const t0 = Date.now();
    try {
      const {
        repoPath = path.resolve(process.cwd(), '../../'),
        baseUrl,
        adapterId = DEFAULT_FRAMEWORK_ID,
        maxRoutes,
        include,
        exclude,
        authEmail,
        authPassword,
        projectId,
      } = (req.query as GenerateQuery) || {};

      // If no baseUrl -> render the HTML form (restores old UX)
      if (!baseUrl) {
        reply.type('text/html').send(renderGenerateForm(''));
        return;
      }

      app.log.info(
        { repoPath, baseUrl, adapterId, include, exclude, maxRoutes, hasAuth: !!(authEmail && authPassword) },
        '[TM] GET /generate params'
      );

      if (typeof maxRoutes === 'number' && Number.isFinite(maxRoutes)) process.env.TM_MAX_ROUTES = String(maxRoutes);
      if (include) process.env.TM_INCLUDE = include;
      if (exclude) process.env.TM_EXCLUDE = exclude;
      if (authEmail) process.env.E2E_EMAIL = authEmail;
      if (authPassword) process.env.E2E_PASS = authPassword;

      assertDirExists(repoPath);
      assertUrl(baseUrl);

      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      // projectId is required: without it, outRoot collapses to the shared
      // adapter-user directory, which every project's "Generate tests" run also
      // reads from — writing there without project scoping silently overwrites
      // one project's specs with another's (see cross-project contamination fix).
      if (!projectId) {
        return reply.code(400).send({ error: "projectId is required" });
      }
      const project = await prisma.project.findFirst({
        where: { id: projectId, ownerId: userId },
        select: { sharedSteps: true },
      });
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const sharedSteps = (project.sharedSteps ?? undefined) as Record<string, any> | undefined;

      const outRoot = adapterProjectDir(adapterId, userId, projectId);
      try {
        await fs.promises.rm(outRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      fs.mkdirSync(outRoot, { recursive: true });

      const result = await generateAndWrite({
        repoPath,
        outRoot,
        baseUrl,
        adapterId,
        options: { include, exclude, maxRoutes, authEmail, authPassword, sharedSteps },
      });
      try {
        await mirrorGeneratedToWeb(repoPath, adapterId, userId, projectId, outRoot);
      } catch (err) {
        app.log.warn({ err }, "[TM] failed to mirror generated specs to apps/web");
      }

      const ms = Date.now() - t0;
      app.log.info({ ms, outRoot }, '[TM] GET /generate OK');
      return reply.send({ ok: true, adapterId, ...result });
    } catch (err) {
      app.log.error(err, '[TM] GET /generate FAILED');
      return sendError(app, reply, err, 500);
    }
  });

  // ----------------------------------------------------------------------------
  // POST /tm/generate  (API style)
  // ----------------------------------------------------------------------------
  app.post<{ Body: GenerateBody }>('/generate', async (req, reply) => {
    const t0 = Date.now();
    try {
      const {
        repoPath = path.resolve(process.cwd(), '../../'), // monorepo root
        baseUrl,
        adapterId = DEFAULT_FRAMEWORK_ID,
        maxRoutes,
        include,
        exclude,
        authEmail,
        authPassword,
        projectId,
      } = req.body || {};

      app.log.info(
        { repoPath, baseUrl, adapterId, include, exclude, maxRoutes, hasAuth: !!(authEmail && authPassword) },
        '[TM] POST /generate params'
      );

      if (!baseUrl) throw new Error('baseUrl is required');

      if (typeof maxRoutes === 'number' && Number.isFinite(maxRoutes)) process.env.TM_MAX_ROUTES = String(maxRoutes);
      if (include) process.env.TM_INCLUDE = include;
      if (exclude) process.env.TM_EXCLUDE = exclude;
      if (authEmail) process.env.E2E_EMAIL = authEmail;
      if (authPassword) process.env.E2E_PASS = authPassword;

      assertDirExists(repoPath);
      assertUrl(baseUrl);

      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      // projectId is required: without it, outRoot collapses to the shared
      // adapter-user directory, which every project's "Generate tests" run also
      // reads from — writing there without project scoping silently overwrites
      // one project's specs with another's (see cross-project contamination fix).
      if (!projectId) {
        return reply.code(400).send({ error: "projectId is required" });
      }
      const project = await prisma.project.findFirst({
        where: { id: projectId, ownerId: userId },
        select: { sharedSteps: true },
      });
      if (!project) return reply.code(404).send({ error: "Project not found" });
      const sharedSteps = (project.sharedSteps ?? undefined) as Record<string, any> | undefined;

      const outRoot = adapterProjectDir(adapterId, userId, projectId);
      try {
        await fs.promises.rm(outRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      fs.mkdirSync(outRoot, { recursive: true });

      const result = await generateAndWrite({
        repoPath,
        outRoot,
        baseUrl,
        adapterId,
        options: { include, exclude, maxRoutes, authEmail, authPassword, sharedSteps },
      });
      try {
        await mirrorGeneratedToWeb(repoPath, adapterId, userId, projectId, outRoot);
      } catch (err) {
        app.log.warn({ err }, "[TM] failed to mirror generated specs to apps/web");
      }

      const ms = Date.now() - t0;
      app.log.info({ ms, outRoot }, '[TM] POST /generate OK');
      return reply.send({ ok: true, adapterId, ...result });
    } catch (err) {
      app.log.error(err, '[TM] POST /generate FAILED');
      return sendError(app, reply, err, 500);
    }
  });

  // ----------------------------------------------------------------------------
  // GET /tm/run/stream
  // ----------------------------------------------------------------------------
  app.get<{ Querystring: RunQuery }>('/run/stream', async (req, reply: FastifyReply) => {
    try {
      const { baseUrl, adapterId = DEFAULT_FRAMEWORK_ID, projectId } = req.query || {};
      app.log.info({ baseUrl, adapterId }, '[TM] /run/stream params');
      if (!baseUrl) throw new Error('baseUrl is required');
      assertUrl(baseUrl);

      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });

      const runId = `run_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      // In-process execution: admitted through the same licensing gate as queued work. Only a
      // project the caller owns is metered (never charge another org for an unverified projectId).
      const ownedProject = projectId ? await prisma.project.findFirst({ where: { id: projectId, ownerId: userId }, select: { id: true } }) : null;
      // A projectId the caller does not own is refused (it also namespaces the output directory).
      if (projectId && !ownedProject) return reply.code(404).send({ error: "Project not found" });
      if (ownedProject) {
        try {
          await admitAndPublish({ sourceType: "inline_run", sourceId: runId, projectId: ownedProject.id, metering: { kind: "root", actor: { type: "user", id: userId }, origin: "manual" } }, null);
        } catch (err) {
          if (err instanceof EntitlementError) return reply.code(403).send({ error: err.message, code: err.code });
          throw err;
        }
      }
      const outRoot = path.join(adapterProjectDir(adapterId, userId, projectId), runId);
      fs.mkdirSync(outRoot, { recursive: true });

      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
      reply.raw.setHeader('Connection', 'keep-alive');
      // @ts-ignore
      reply.raw.flushHeaders?.();

      const send = (line: string) =>
        reply.raw.write(`data: ${line.replace(/\r?\n/g, '\n')}\n\n`);

      try {
        const exitCode = await runAdapter({
          outRoot,
          adapterId,
          env: { TM_BASE_URL: baseUrl, TM_RUN_ID: runId },
          onLine: (l: string) => {
            if (IS_DEV) process.stdout.write(l);
            send(l);
          },
        });
        send(`[EXIT] code=${exitCode}`);
      } catch (inner) {
        app.log.error(inner, '[TM] runAdapter error');
        send(`[ERROR] ${(inner as any)?.message || String(inner)}`);
      } finally {
        reply.raw.end();
      }
    } catch (err) {
      return sendError(app, reply, err, 500);
    }
  });

  // ----------------------------------------------------------------------------
  // GET /tm/generated/list
  // ----------------------------------------------------------------------------
  app.get('/generated/list', async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { adapterId = DEFAULT_FRAMEWORK_ID, projectId } = (req.query as any) || {};
      let root = adapterProjectDir(adapterId, userId, projectId);
      if (projectId && !fs.existsSync(root)) {
        const fallback = adapterDir(adapterId, userId);
        if (fs.existsSync(fallback)) root = fallback;
      }
      if (!fs.existsSync(root)) return reply.send({ files: [] });

      const list = listGeneratedSpecFiles(adapterId, userId, projectId);
      app.log.info({ count: list.length }, '[TM] generated files listed');
      return reply.send({ root, files: list });
    } catch (err) {
      return sendError(app, reply as any, err, 500);
    }
  });

  // ----------------------------------------------------------------------------
  // GET /tm/generated/file
  // ----------------------------------------------------------------------------
  app.get('/generated/file', async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });

      const { adapterId = DEFAULT_FRAMEWORK_ID, projectId, file } = (req.query as any) || {};
      if (!file) return reply.code(400).send({ ok: false, error: 'file required' });
      if (!artifactIdSafe(adapterId) || (projectId && !artifactIdSafe(projectId))) return artifactSecurityResponse(reply);
      if (projectId && !await prisma.project.findFirst({ where: { id: projectId, ownerId: userId }, select: { id: true } })) return reply.code(404).send({ error: 'Project not found' });

      let base = adapterProjectDir(adapterId, userId, projectId);

      const abs = path.join(base, file);

      if (!abs.startsWith(base)) return reply.code(400).send({ ok: false, error: 'bad path' });
      if (!fs.existsSync(abs)) return reply.code(404).send({ ok: false, error: 'not found' });

      reply.type('text/plain');
      const bytes = await readExportSource(base, abs);
      if (!projectId) return artifactSecurityResponse(reply);
      assertSourceExportConfidential(bytes, await projectArtifactSecrets(projectId));
      return reply.send(bytes.toString('utf8'));
    } catch (err) {
      if ((err as any)?.code === 'ARTIFACT_SECURITY_BLOCKED') return artifactSecurityResponse(reply);
      return sendError(app, reply as any, err, 500);
    }
  });

  // ----------------------------------------------------------------------------
  // GET /tm/generated/download (zip bundle of generated specs)
  // ----------------------------------------------------------------------------
  app.get("/generated/download", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { adapterId = DEFAULT_FRAMEWORK_ID, projectId } = (req.query as any) || {};
      if (!artifactIdSafe(adapterId) || (projectId && !artifactIdSafe(projectId))) return artifactSecurityResponse(reply);
      if (projectId && !await prisma.project.findFirst({ where: { id: projectId, ownerId: userId }, select: { id: true } })) return reply.code(404).send({ error: 'Project not found' });
      const root = resolveGeneratedSource(adapterId, userId, projectId);
      if (!root || !fs.existsSync(root)) {
        return reply.code(404).send({ error: "Generated bundle not found" });
      }

      const files = await sourceBundleFiles(root); // validate before opening the response stream
      if (!projectId) return artifactSecurityResponse(reply);
      const secrets = await projectArtifactSecrets(projectId);
      for (const file of files) assertSourceExportConfidential(file.data, secrets);
      const safeProject = projectId ? `-${projectId}` : "";
      const filename = `generated-${adapterId}${safeProject}.zip`;
      reply.header("Content-Type", "application/zip");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);

      const archive = archiver("zip", { zlib: { level: 9 } });
      archive.on("error", (err) => {
        app.log.error(err, "[TM] download archive failed");
        reply.raw.destroy(err as Error);
      });
      for (const file of files) archive.append(file.data, { name: file.name });
      archive.pipe(reply.raw);
      await archive.finalize();
    } catch (err) {
      if ((err as any)?.code === 'ARTIFACT_SECURITY_BLOCKED') return artifactSecurityResponse(reply);
      return sendError(app, reply as any, err, 500);
    }
  });

  // Legacy shortcut used by the UI
  app.get("/download", async (req, reply) => {
    return app.inject({
      method: "GET",
      url: `/tm/generated/download${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`,
      headers: req.headers as any,
    }).then((res) => {
      reply.raw.writeHead(res.statusCode, res.headers as any);
      reply.raw.end(res.rawPayload);
    });
  });
  // ---------------------------------------------------------------------------
  // NEW: Suite endpoints
  // ---------------------------------------------------------------------------

  // GET /tm/suite/projects -> list generated + curated spec roots
  app.get("/suite/projects", async (req, reply) => {
    const { userId } = getAuth(req);
    if (!userId) return reply.code(401).send({ error: "Unauthorized" });
    return { projects: await listSpecProjectsForUser(userId) };
  });
  app.patch("/suite/projects/:id", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { id } = req.params as { id: string };
      const body = (req.body as any) || {};
      const newName = (body.name || "").trim();
      if (!newName) {
        return reply.code(400).send({ error: "name is required" });
      }
      const suite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { id: true, name: true, rootRel: true, projectId: true, project: { select: { ownerId: true } } },
      });
      if (!suite || suite.project.ownerId !== userId) {
        return reply.code(404).send({ error: "Project not found" });
      }
      const updated = await prisma.curatedSuite.update({ where: { id }, data: { name: newName } });
      const manifest = readCuratedManifest();
      const existing = manifest.projects.find((p) => p.id === id);
      if (existing) {
        existing.name = newName;
      } else {
        manifest.projects.push({ id, name: newName, root: updated.rootRel, locked: [] });
      }
      writeCuratedManifest(manifest);
      return reply.send({ project: { id, name: newName, type: "curated", locked: existing?.locked ?? [] } });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });
  app.delete("/suite/projects/:id", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { id } = req.params as { id: string };
      const suite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { rootRel: true, project: { select: { ownerId: true } } },
      });
      if (!suite || suite.project.ownerId !== userId) {
        return reply.code(404).send({ error: "Project not found" });
      }
      await prisma.curatedSuite.delete({ where: { id } });
      const manifest = readCuratedManifest();
      const idx = manifest.projects.findIndex((p) => p.id === id);
      if (idx !== -1) manifest.projects.splice(idx, 1);
      writeCuratedManifest(manifest);
      const dir = path.resolve(CURATED_ROOT, suite.rootRel);
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      return reply.code(204).send();
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  app.post("/suite/projects", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });

      const body = (req.body as any) || {};
      const name = (body.name || "").trim();
      const projectId = (body.projectId || "").trim();
      if (!name || !projectId) {
        return reply.code(400).send({ error: "projectId and name are required" });
      }

      const proj = await prisma.project.findUnique({
        where: { id: projectId },
        select: { ownerId: true },
      });
      if (!proj || proj.ownerId !== userId) {
        return reply.code(404).send({ error: "Project not found" });
      }

      const slug = slugify(name);
      const rootRel = `project-${projectId}/${slug}`;
      const abs = path.resolve(CURATED_ROOT, rootRel);
      fs.mkdirSync(abs, { recursive: true });

      const suite = await prisma.curatedSuite.create({
        data: { projectId, name, rootRel },
      });

      const manifest = readCuratedManifest();
      const existing = manifest.projects.find((p) => p.id === suite.id);
      if (existing) {
        existing.name = suite.name;
        existing.root = suite.rootRel;
      } else {
        manifest.projects.push({ id: suite.id, name: suite.name, root: suite.rootRel, locked: [] });
      }
      writeCuratedManifest(manifest);

      return reply.code(201).send({
        project: { id: suite.id, name: suite.name, type: "curated", projectId },
      });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  // Sync a curated suite from generated specs
  app.post("/suite/projects/:id/sync-from-generated", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { id } = req.params as { id: string };
      const body = (req.body as any) || {};
      const adapterId = (body.adapterId || DEFAULT_FRAMEWORK_ID).trim();
      const mode = (body.mode || "replaceSuite") as "replaceSuite" | "overwriteMatches" | "addMissing";

      const suite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { id: true, name: true, rootRel: true, projectId: true, project: { select: { ownerId: true } } },
      });
      if (!suite || suite.project.ownerId !== userId) {
        return reply.code(404).send({ error: "Project not found" });
      }

      let targetSuite = suite;
      let createdSuite: { id: string; name: string; rootRel: string; projectId: string } | null = null;
      if (suite.projectId) {
        const agentId = `agent-${suite.projectId}`;
        if (suite.projectId && id === agentId) {
          const existing = await prisma.curatedSuite.findFirst({
            where: {
              projectId: suite.projectId,
              id: { not: agentId },
              project: { ownerId: userId },
            },
            select: { id: true, name: true, rootRel: true, projectId: true },
            orderBy: { updatedAt: "desc" },
          });
          if (existing) {
            targetSuite = { ...suite, ...existing };
          } else {
            const project = await prisma.project.findUnique({
              where: { id: suite.projectId },
              select: { name: true },
            });
            const suiteName = `${project?.name ?? "Project"} Suite`;
            const slug = slugify(suiteName);
            const rootRel = `project-${suite.projectId}/${slug}`;
            const created = await prisma.curatedSuite.create({
              data: { projectId: suite.projectId, name: suiteName, rootRel },
              select: { id: true, name: true, rootRel: true, projectId: true },
            });
            const manifest = readCuratedManifest();
            const existingEntry = manifest.projects.find((p) => p.id === created.id);
            if (existingEntry) {
              existingEntry.name = created.name;
              existingEntry.root = created.rootRel;
            } else {
              manifest.projects.push({ id: created.id, name: created.name, root: created.rootRel, locked: [] });
            }
            writeCuratedManifest(manifest);
            createdSuite = created;
            targetSuite = { ...suite, ...created };
          }
        }
      }

      const projectRoot = targetSuite.projectId
        ? resolveGeneratedSource(adapterId, userId, targetSuite.projectId)
        : null;

      // When the suite belongs to a specific project, only sync specs generated for that
      // project. Do NOT fall back to the user-level folder — that contains every project's
      // specs and causes cross-project bleed.
      if (targetSuite.projectId && !projectRoot) {
        return reply.code(404).send({
          error: `No generated specs found for this project (${adapterId}). Run generation for this project first, then sync.`,
        });
      }

      const sourceRoot =
        projectRoot ?? resolveGeneratedSource(adapterId, userId, undefined) ?? path.join(GENERATED_ROOT, `${adapterId}-${userId}`);
      if (!fs.existsSync(sourceRoot)) {
        return reply.code(404).send({ error: `No generated specs found for ${adapterId}` });
      }

      const destRoot = path.resolve(CURATED_ROOT, targetSuite.rootRel);
      fs.mkdirSync(destRoot, { recursive: true });

      if (mode === "replaceSuite") {
        await fs.promises.rm(destRoot, { recursive: true, force: true }).catch(() => {});
        await fs.promises.mkdir(destRoot, { recursive: true });
      }

      // Specs plus their relative-import closure (fixtures, page objects, helpers) at the same
      // relative paths; existing suite edits are only overwritten in an overwriting mode.
      const plan = await planSuiteSync({ sourceRoot, destRoot, specGlobs: suiteSyncFileGlobs(adapterId), manifestGlobs: SUITE_SYNC_MANIFEST_GLOBS, mode });
      const copied = await applySuiteSync(plan, sourceRoot, destRoot);
      const missingAfterSync = await findMissingLocalImports(destRoot);

      return reply.send({
        ok: true,
        mode,
        copied,
        skipped: plan.skipped.map((s) => s.rel),
        dependenciesAdded: plan.copy.filter((c) => c.role !== "spec").map((c) => c.rel),
        conflicts: plan.conflicts,
        // Imports the generated source itself cannot satisfy, and anything still unresolved in
        // the suite after syncing - surfaced so a broken suite is never reported as synced.
        unresolvedInSource: plan.unresolvedInSource,
        missingDependencies: missingAfterSync,
        suiteId: targetSuite.id,
        suiteName: createdSuite?.name,
        project: createdSuite ? { id: createdSuite.id, name: createdSuite.name, type: "curated", projectId: createdSuite.projectId } : undefined,
      });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  app.post("/suite/projects/:id/specs", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const destSuite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { rootRel: true, project: { select: { ownerId: true } } },
      });
      if (!destSuite || destSuite.project.ownerId !== userId) {
        return reply.code(404).send({ error: "Project not found" });
      }

      const body = (req.body as any) || {};
      const relativePath = (body.path || "").trim();
      if (!relativePath) {
        return reply.code(400).send({ error: "path is required" });
      }
      const sourceProjectId = (body.sourceProjectId || DEFAULT_FRAMEWORK_ID).trim();

      const sourceRoot = await resolveProjectRoot(sourceProjectId);
      const destRoot = path.resolve(CURATED_ROOT, destSuite.rootRel);
      const sourceAbs = path.resolve(sourceRoot, relativePath);
      const destAbs = path.resolve(destRoot, relativePath);

      ensureWithin(sourceRoot, sourceAbs);
      await fs.promises.stat(sourceAbs);
      ensureWithin(destRoot, destAbs);
      await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
      await fs.promises.copyFile(sourceAbs, destAbs);

      return reply.code(201).send({
        ok: true,
        projectId: id,
        path: relativePath,
      });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  app.patch("/suite/projects/:id/specs", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { id } = req.params as { id: string };
      const body = (req.body as any) || {};
      const relPath = (body.path || "").trim();
      const lockedFlag = body.locked;
      if (!relPath || typeof lockedFlag !== "boolean") {
        return reply.code(400).send({ error: "path and locked flag are required" });
      }
      const suite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { rootRel: true, project: { select: { ownerId: true } } },
      });
      if (!suite || suite.project.ownerId !== userId) {
        return reply.code(404).send({ error: "Project not found" });
      }
      const proj = setSpecLock(id, relPath, lockedFlag, suite.rootRel);
      return reply.send({
        ok: true,
        projectId: id,
        locked: proj.locked ?? [],
      });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  // Delete a single spec from a suite (curated or generated)
  app.delete("/suite/projects/:id/specs", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { id } = req.params as { id: string };
      const { path: relPath } = (req.query as any) || {};
      const bodyPath = (req.body as any)?.path;
      const targetPath = (relPath || bodyPath || "").trim();
      if (!targetPath) return reply.code(400).send({ error: "path is required" });

      const suite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { rootRel: true, project: { select: { ownerId: true } } },
      });

      // Curated suite delete (existing behavior)
      if (suite && suite.project.ownerId === userId) {
        const root = path.resolve(CURATED_ROOT, suite.rootRel);
        const abs = path.resolve(root, targetPath);
        ensureWithin(root, abs);
        const exists = fs.existsSync(abs);
        if (exists) {
          await fs.promises.rm(abs, { force: true });
          // clean up empty dirs up to root
          let dir = path.dirname(abs);
          while (dir.startsWith(root)) {
            try {
              const entries = fs.readdirSync(dir);
              if (entries.length) break;
              fs.rmdirSync(dir);
            } catch {
              break;
            }
            dir = path.dirname(dir);
          }
        }

        // remove from manifest locked list if present
        const manifest = readCuratedManifest();
        const proj = manifest.projects.find((p) => p.id === id);
        if (proj?.locked?.length) {
          proj.locked = proj.locked.filter((p) => p !== targetPath);
          writeCuratedManifest(manifest);
        }

        return reply.code(exists ? 200 : 404).send({ ok: exists, deleted: exists });
      }

      // Generated suite delete (id format: <adapter>-<userId>)
      if (id.endsWith(userId)) {
        const root = path.resolve(GENERATED_ROOT, id);
        const abs = path.resolve(root, targetPath);
        ensureWithin(root, abs);
        const exists = fs.existsSync(abs);
        if (exists) {
          await fs.promises.rm(abs, { force: true });
          // clean up empty dirs up to suite root
          let dir = path.dirname(abs);
          while (dir.startsWith(root)) {
            try {
              const entries = fs.readdirSync(dir);
              if (entries.length) break;
              fs.rmdirSync(dir);
            } catch {
              break;
            }
            dir = path.dirname(dir);
          }
        }
        return reply.code(exists ? 200 : 404).send({ ok: exists, deleted: exists });
      }

      return reply.code(404).send({ error: "Project not found" });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  // DELETE /tm/suite/projects/:id/folder?path=<rel-folder-path>
  // Recursively deletes a folder and all spec files inside it from disk.
  app.delete("/suite/projects/:id/folder", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { id } = req.params as { id: string };
      const { path: relPath } = (req.query as any) || {};
      const targetPath = (relPath || "").trim();
      if (!targetPath) return reply.code(400).send({ error: "path is required" });

      const suite = await prisma.curatedSuite.findUnique({
        where: { id },
        select: { rootRel: true, name: true, projectId: true, project: { select: { ownerId: true } } },
      });

      let root: string | null = null;
      if (suite && suite.project.ownerId === userId) {
        const curatedSuiteObj: CuratedSuiteWithOwner = {
          id,
          name: suite.name ?? "",
          rootRel: suite.rootRel,
          projectId: suite.projectId ?? "",
          ownerId: suite.project.ownerId,
        };
        root = resolveCuratedRoot(curatedSuiteObj) ?? null;
      } else if (id.endsWith(userId)) {
        root = path.resolve(GENERATED_ROOT, id);
      }

      if (!root) return reply.code(404).send({ error: "Suite not found" });

      const abs = path.resolve(root, targetPath);
      ensureWithin(root, abs);
      const exists = fs.existsSync(abs);
      if (exists) {
        await fs.promises.rm(abs, { recursive: true, force: true });
      }
      return reply.send({ ok: true, deleted: exists });
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  app.get("/suite/spec-content", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const { projectId, path: relPath } = (req.query as any) || {};
      if (!projectId || !relPath) {
        return reply.code(400).send({ error: "Missing projectId or path" });
      }
      if (!artifactIdSafe(projectId)) return artifactSecurityResponse(reply);
      const suite = await prisma.curatedSuite.findUnique({
        where: { id: projectId },
        select: { rootRel: true, name: true, projectId: true, project: { select: { ownerId: true } } },
      });
      let curatedSuite: CuratedSuiteWithOwner | null = null;
      if (suite && suite.project.ownerId === userId) {
        curatedSuite = {
          id: projectId,
          name: suite.name ?? "",
          rootRel: suite.rootRel,
          projectId: suite.projectId ?? "",
          ownerId: suite.project.ownerId,
        };
      }
      // No manifest-fallback branch here: CuratedProject (the manifest entry type) carries
      // no ownerId/public field, so there is no trustworthy signal to grant access on. A
      // DB-owned CuratedSuite is the only way to establish ownership for this branch.
      if (!curatedSuite) {
        // Filesystem existence alone is not an ownership signal either. The one legitimate
        // convention already established elsewhere in this file (GET /suite/specs) is that
        // a user-suffixed projectId belongs to the caller only when it ends with their own
        // userId — reuse that same check here rather than trusting directory existence.
        if (!projectId.endsWith(userId)) {
          return reply.code(403).send({ error: "Forbidden" });
        }
        // A generated-suite path starts with its owning logical project id. Resolve that DB
        // project before reading so the generic adapter/owner suite cannot cross project
        // boundaries, and apply the same source/confidentiality checks as curated exports.
        const generatedPath = logicalProjectIdFromGeneratedPath(relPath);
        if (!generatedPath) return artifactSecurityResponse(reply);
        const { projectId: logicalProjectId, normalized } = generatedPath;
        if (!artifactIdSafe(logicalProjectId)) return artifactSecurityResponse(reply);
        const generatedProject = await prisma.project.findUnique({
          where: { id: logicalProjectId },
          select: { ownerId: true },
        });
        if (!generatedProject || generatedProject.ownerId !== userId) {
          return reply.code(403).send({ error: "Forbidden" });
        }
        const generatedRoot = path.resolve(GENERATED_ROOT, projectId);
        const generatedFile = path.resolve(generatedRoot, normalized);
        ensureWithin(generatedRoot, generatedFile);
        const bytes = await readExportSource(generatedRoot, generatedFile);
        assertSourceExportConfidential(bytes, await projectArtifactSecrets(logicalProjectId));
        return { content: bytes.toString("utf8") };
      }
      const found = findCuratedFile(curatedSuite, relPath);
      if (!found) {
        return reply.code(404).send({ error: "Spec not found in curated suite" });
      }
      ensureWithin(found.root, found.abs);
      const bytes = await readExportSource(found.root, found.abs);
      assertSourceExportConfidential(bytes, await projectArtifactSecrets(curatedSuite.projectId));
      const content = bytes.toString("utf8");
      const ext = path.extname(found.abs).toLowerCase();
      const coerced = coercePlaywrightTestSource(
        content,
        path.basename(relPath).replace(/\.spec\.[a-z]+$/i, ""),
        ext === ".ts" || ext === ".tsx"
      );
      return { content: coerced.changed ? coerced.content : content };
    } catch (err) {
      if (err?.code === "ARTIFACT_SECURITY_BLOCKED") return artifactSecurityResponse(reply);
      return sendError(app, reply, err);
    }
  });

  app.put("/suite/spec-content", async (req, reply) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return reply.code(401).send({ error: "Unauthorized" });
      const body = (req.body as any) || {};
      const projectId = (body.projectId || "").trim();
      const relPath = (body.path || "").trim();
      const content = typeof body.content === "string" ? body.content : null;
      if (!projectId || !relPath || content === null) {
        return reply.code(400).send({ error: "projectId, path, and content are required" });
      }
      const suite = await prisma.curatedSuite.findUnique({
        where: { id: projectId },
        select: { rootRel: true, project: { select: { ownerId: true } } },
      });
      // Fail closed: a manifest entry with no matching DB-owned CuratedSuite carries no
      // ownership signal at all (CuratedProject has no ownerId/public field), so it must
      // never grant access — previously this branch self-assigned ownerId: userId to any
      // authenticated caller who knew/guessed a manifest project id.
      if (!suite || suite.project.ownerId !== userId) {
        return reply.code(403).send({ error: "Forbidden" });
      }
      const curatedSuite: CuratedSuiteWithOwner = {
        id: projectId,
        name: "",
        rootRel: suite.rootRel,
        projectId: "",
        ownerId: suite.project.ownerId,
      };
      const root = resolveCuratedRoot(curatedSuite, true);
      const abs = path.resolve(root, relPath);
      ensureWithin(root, abs);
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, content, "utf8");
      return { ok: true };
    } catch (err) {
      return sendError(app, reply, err);
    }
  });

  // GET /tm/suite/specs?projectId=<id>&root=<optional override>
  app.get("/suite/specs", async (req, reply) => {
    const { userId } = getAuth(req);
    if (!userId) return reply.code(401).send({ error: "Unauthorized" });

    const { projectId, root } = (req.query as any) || {};
    if (!projectId) return reply.code(400).send({ error: "Missing projectId" });

    // Allow either user-suffixed generated suites OR projects owned by this user.
    let isAllowed = projectId.endsWith(userId);
    let curatedSuite: CuratedSuiteWithOwner | null = null;
    if (!isAllowed) {
      try {
        const suite = await prisma.curatedSuite.findUnique({
          where: { id: projectId },
          select: {
            id: true,
            name: true,
            rootRel: true,
            projectId: true,
            project: { select: { ownerId: true } },
          },
        });
        if (suite && suite.project.ownerId === userId) {
          curatedSuite = {
            id: suite.id,
            name: suite.name,
            rootRel: suite.rootRel,
            projectId: suite.projectId,
            ownerId: suite.project.ownerId,
          };
          isAllowed = true;
        } else {
          const proj = await prisma.project.findUnique({
            where: { id: projectId },
            select: { ownerId: true },
          });
          if (proj?.ownerId === userId) isAllowed = true;
        }
      } catch {
        /* ignore */
      }
    }
    if (!isAllowed) return reply.code(404).send({ error: "Suite not found" });

    try {
      if (!curatedSuite) {
        const manifestEntry = getCuratedProject(projectId);
        if (manifestEntry?.root) {
          curatedSuite = {
            id: projectId,
            name: manifestEntry.name ?? projectId,
            rootRel: manifestEntry.root ?? projectId,
            projectId: "",
            ownerId: userId,
          };
        }
      }
      if (curatedSuite) {
        const specRoot = resolveCuratedRoot(curatedSuite);
        if (!specRoot || !fs.existsSync(specRoot)) return [];
        const files = await globby(VISIBLE_SUITE_FILE_GLOBS, { cwd: specRoot, dot: false });
        return files.map((rel) => ({ path: rel }));
      }
      const seen = new Set<string>();
      const out: Array<{ path: string }> = [];
      const curatedRoots = projectCuratedRoots(projectId);
      for (const specRoot of curatedRoots) {
        const files = await globby(VISIBLE_SUITE_FILE_GLOBS, { cwd: specRoot, dot: false });
        for (const rel of files) {
          const key = rel.replace(/\\/g, "/");
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ path: rel });
        }
      }
      const roots = resolveGeneratedRoots(projectId, root);
      for (const specRoot of roots) {
        const files = await globby(VISIBLE_SUITE_FILE_GLOBS, { cwd: specRoot, dot: false });
        for (const rel of files) {
          const key = rel.replace(/\\/g, "/");
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ path: rel });
        }
      }
      return out;
    } catch {
      // Last resort: return empty list so UI can still render and allow new suites to be created.
      return [];
    }
  });

  // GET /tm/suite/cases?projectId=<id>&path=<repo-relative>&root=<optional>
  app.get("/suite/cases", async (req, reply) => {
    const { userId } = getAuth(req);
    if (!userId) return reply.code(401).send({ error: "Unauthorized" });

    const { projectId, path: relPath, root } = (req.query as any) || {};
    if (!projectId || !relPath) return reply.code(400).send({ error: "Missing projectId or path" });

    // Allow either user-suffixed generated suites OR projects owned by this user.
    let isAllowed = projectId.endsWith(userId);
    let curatedSuite: CuratedSuiteWithOwner | null = null;
    if (!isAllowed) {
      try {
        const suite = await prisma.curatedSuite.findUnique({
          where: { id: projectId },
          select: {
            id: true,
            name: true,
            rootRel: true,
            projectId: true,
            project: { select: { ownerId: true } },
          },
        });
        if (suite && suite.project.ownerId === userId) {
          curatedSuite = {
            id: suite.id,
            name: suite.name,
            rootRel: suite.rootRel,
            projectId: suite.projectId,
            ownerId: suite.project.ownerId,
          };
          isAllowed = true;
        } else {
          const proj = await prisma.project.findUnique({
            where: { id: projectId },
            select: { ownerId: true },
          });
          if (proj?.ownerId === userId) isAllowed = true;
        }
      } catch {
        /* ignore */
      }
    }
    if (!isAllowed) return reply.code(404).send({ error: "Suite not found" });

    try {
      if (!curatedSuite) {
        const manifestEntry = getCuratedProject(projectId);
        if (manifestEntry?.root) {
          curatedSuite = {
            id: projectId,
            name: manifestEntry.name ?? projectId,
            rootRel: manifestEntry.root ?? projectId,
            projectId: "",
            ownerId: userId,
          };
        }
      }
      let abs: string | null = null;
      if (curatedSuite) {
        const found = findCuratedFile(curatedSuite, relPath);
        if (found) abs = found.abs;
      } else {
        const curatedRoots = projectCuratedRoots(projectId);
        for (const base of curatedRoots) {
          const candidate = path.join(base, relPath);
          if (fs.existsSync(candidate)) {
            abs = candidate;
            break;
          }
        }
      }
      if (!abs && !curatedSuite) {
        const roots = resolveGeneratedRoots(projectId, root);
        for (const base of roots) {
          const candidate = path.join(base, relPath);
          if (fs.existsSync(candidate)) {
            abs = candidate;
            break;
          }
        }
      }
      if (!abs) {
        const roots = projectCuratedRoots(projectId);
        for (const base of roots) {
          const candidate = path.join(base, relPath);
          if (fs.existsSync(candidate)) {
            abs = candidate;
            break;
          }
        }
      }
      if (!abs) return [];
      let src = await fs.promises.readFile(abs, "utf8");
      const ext = path.extname(abs).toLowerCase();
      const coerced = coercePlaywrightTestSource(
        src,
        path.basename(relPath).replace(/\.spec\.[a-z]+$/i, ""),
        ext === ".ts" || ext === ".tsx"
      );
      if (coerced.changed) {
        src = coerced.content;
        await fs.promises.writeFile(abs, src, "utf8");
      }

      return parseSuiteCases(relPath, src);
    } catch {
      // If we still can't read cases, treat as empty so the UI can proceed.
      return [];
    }
  });

  // ----------------------------------------------------------------------------
  // GET /tm/health
  // ----------------------------------------------------------------------------
  app.get('/health', async (req, reply) => {
    const repoDefault = path.resolve(process.cwd(), '../../');
    const adapterId = (req.query as any)?.adapterId || DEFAULT_FRAMEWORK_ID;
    const outRoot = path.join(GENERATED_ROOT, adapterId);
    const exists = (p: string) => {
      try { return fs.existsSync(p) ? (fs.statSync(p).isDirectory() ? 'dir' : 'file') : 'missing'; }
      catch { return 'error'; }
    };
    return reply.send({
      ok: true,
      cwd: process.cwd(),
      repoDefault,
      repoDefaultStatus: exists(repoDefault),
      generatedRoot: GENERATED_ROOT,
      outRoot,
      outRootStatus: exists(outRoot),
      node: process.version,
    });
  });

  app.get('/runs/:id/tests', async (req, reply) => {
    try {
      const runId = (req.params as any).id as string;
      const outDir = path.join(GENERATED_ROOT, runId);
      const jsonPath = path.join(outDir, 'report.json');

      if (!fs.existsSync(jsonPath)) {
        return reply.code(404).send({ ok: false, error: 'report.json not found for this run' });
      }

      const raw = fs.readFileSync(jsonPath, 'utf-8');
      const report = JSON.parse(raw);

      const rows: Array<{ title: string; file: string; status: string; duration: number }> = [];

      const walk = (node: any, file?: string) => {
        if (!node) return;
        if (node.file) file = node.file;
        if (node.tests) {
          for (const t of node.tests) {
            const res = t.results?.[0];
            rows.push({
              title: t.titlePath?.join(' â€º ') || t.title,
              file: file || t.location?.file || 'unknown',
              status: res?.status || t.outcome || 'unknown',
              duration: res?.duration || 0,
            });
          }
        }
        if (node.suites) node.suites.forEach((s: any) => walk(s, file));
        if (node.specs) node.specs.forEach((s: any) => walk(s, s.file || file));
      };

      walk(report);
      return reply.send({ tests: rows });
    } catch (err: any) {
      return sendError(app, reply as any, err, 500);
    }
  });


}
// apps/api/src/testmind/runtime/routes.ts
export async function discoverRoutesFromRepo(_repoPath: string) {
  return { routes: ["/", "/pricing", "/login", "/signup", "/case-type-selection"] };
}
