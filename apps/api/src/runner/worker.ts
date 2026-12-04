import { Worker, Job, UnrecoverableError } from 'bullmq';
import path from 'path';
import fs from 'fs/promises';
import fsSync from 'fs';
import { execa } from 'execa';
import { prisma } from '../prisma.js';
import { redis } from './redis.js';
import { makeWorkdir, rmrf } from './workdir.js';
import { cloneRepo } from './git.js';
import { detectFramework, installDeps, runTests } from './node-test-exec.js';
import { resolveCredentialEnv } from '../lib/qe-credentials.js';
import { QE_AUTH_ENV } from '../testmind/pipeline/qe-codegen.js';
import { parseResults, type ParsedCase } from './result-parsers.js';
import { normalizeSpecFileKey } from './persist-run-results.js';
import { scheduleSelfHealingForRun } from './self-heal.js';
import { finalizeLatestTestState } from './finalize-latest-test-state.js';
import { readSelfHealPolicy } from '../ai/core/policy.js';
import { promoteVerifiedLiveSelectors } from '../lib/locator-promotion.js';
import { finalizeStagedRepair } from '../ai/core/staged-repair.js';
import { authorizeRepairVerification } from '../ai/core/repair-verification-target.js';
import { assertNoRepairPublication } from '../ai/core/repair-publication.js';
import type { RunPayload } from './queue.js';
import { playwrightFailureKind, runnerArtifactReferences } from './run-reporting.js';
import { findMissingLocalImports, describeMissingImports } from '../testmind/suite-sync.js';
import { specBindsTestIdentifier } from './live-preview-guard.js';
import { resolveAiGeneratedDir, resolveExistingAiTarget } from './ai-run-target.js';
import { analyzeFailure } from './ai-analysis.js';
import type { LocatorBucket } from '../testmind/runtime/locator-store.js';
import { REPORT_ROOT } from '../lib/storageRoots.js';
import { authorizedWorkflowContext } from '../lib/workflow-execution-policy.js';
import { validateWorkflowTarget } from '../lib/workflow-http.js';
import { checkTestTarget, OutboundPolicyError } from '../lib/outbound-policy.js';
import { startEgressProxy, type EgressProxy } from '../lib/egress-proxy.js';
import { decryptSecret } from '../lib/crypto.js';
import { runAdapter } from '../testmind/service.js';
import { DEFAULT_FRAMEWORK_ID } from '@testmind/core/framework';
import { isLikelyGitRepoUrl } from '../lib/git-url.js';
import { finalizeRepairVerification } from '../lib/repair-verification.js';

const SELF_HEAL_POLICY = readSelfHealPolicy();

type RunStatus = "queued" | "running" | "succeeded" | "failed";
type ResultStatus = "passed" | "failed" | "skipped" | "error";
const TestRunStatus: Record<RunStatus, RunStatus> = {
  queued: "queued",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
};
const TestResultStatus: Record<ResultStatus, ResultStatus> = {
  passed: "passed",
  failed: "failed",
  skipped: "skipped",
  error: "error",
};

function mapStatus(s: string): ResultStatus {
  if (s === 'passed') return TestResultStatus.passed;
  if (s === 'failed' || s === 'error') return TestResultStatus.failed;
  if (s === 'skipped') return TestResultStatus.skipped;
  return TestResultStatus.error;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeTitle(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u2192\u21D2]/g, "->")
    .replace(/\u203A/g, ">")
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildLooseGrepFromTitle(title: string): string {
  if (!title.trim()) return "";
  return `(?:^|\\s)${escapeRegex(title)}(?:$|\\s)`;
}

const AI_LIVE_PREVIEW_MARKER = "const LIVE_PREVIEW_ENABLED = process.env.TM_LIVE_PREVIEW === '1';";

function injectLivePreviewHooks(specContent: string): string {
  if (specContent.includes(AI_LIVE_PREVIEW_MARKER)) {
    return specContent;
  }
  // The hooks call test.beforeEach - never inject into a spec without a `test` binding (e.g. QE
  // specs built on the ./fixtures `qe` fixture), which would write broken code into the suite.
  if (!specBindsTestIdentifier(specContent)) {
    return specContent;
  }

  let next = specContent;
  const extraImports: string[] = [];
  if (!/import\s+fs\s+from\s+['"]node:fs\/promises['"]/.test(next)) {
    extraImports.push("import fs from 'node:fs/promises';");
  }
  if (!/import\s+path\s+from\s+['"]node:path['"]/.test(next)) {
    extraImports.push("import path from 'node:path';");
  }

  if (extraImports.length) {
    const importMatches = [...next.matchAll(/^import .*;$/gm)];
    if (importMatches.length) {
      const last = importMatches[importMatches.length - 1];
      const insertAt = (last.index ?? 0) + last[0].length;
      next = `${next.slice(0, insertAt)}\n${extraImports.join("\n")}${next.slice(insertAt)}`;
    } else {
      next = `${extraImports.join("\n")}\n${next}`;
    }
  }

  const helperBlock = [
    "",
    "const RUN_LOG_DIR = process.env.TM_RUN_LOG_DIR || process.env.PW_OUTPUT_DIR;",
    "const LIVE_PREVIEW_ENABLED = process.env.TM_LIVE_PREVIEW === '1';",
    "const __TM_LIVE_PREVIEW_STOP = new WeakMap<any, () => void>();",
    "",
    "function __tmStartLivePreview(page: any) {",
    "  if (!LIVE_PREVIEW_ENABLED || !RUN_LOG_DIR) return;",
    "  const liveDir = path.join(RUN_LOG_DIR, 'live');",
    "  let stopped = false;",
    "  const capture = async () => {",
    "    if (stopped) return;",
    "    try {",
    "      await fs.mkdir(liveDir, { recursive: true });",
    "      await page.screenshot({ path: path.join(liveDir, 'latest.png'), fullPage: true });",
    "    } catch {",
    "      // ignore live preview capture failures",
    "    }",
    "  };",
    "  void capture();",
    "  const interval = setInterval(capture, 1500);",
    "  __TM_LIVE_PREVIEW_STOP.set(page, () => {",
    "    stopped = true;",
    "    clearInterval(interval);",
    "  });",
    "}",
    "",
    "test.beforeEach(async ({ page }: any) => {",
    "  __tmStartLivePreview(page);",
    "});",
    "",
    "test.afterEach(async ({ page }: any) => {",
    "  const stopLive = __TM_LIVE_PREVIEW_STOP.get(page);",
    "  if (stopLive) stopLive();",
    "});",
    "",
  ].join("\n");

  const importMatches = [...next.matchAll(/^import .*;$/gm)];
  if (importMatches.length) {
    const last = importMatches[importMatches.length - 1];
    const insertAt = (last.index ?? 0) + last[0].length;
    return `${next.slice(0, insertAt)}\n${helperBlock}${next.slice(insertAt)}`;
  }
  return `${helperBlock}${next}`;
}

async function ensureAiLivePreviewInstrumentation(specPath?: string | null) {
  if (!specPath) return;
  if (!/\.(ts|js|mts|cts|mjs|cjs)$/i.test(specPath)) return;
  let current = "";
  try {
    current = await fs.readFile(specPath, "utf8");
  } catch {
    return;
  }
  const patched = injectLivePreviewHooks(current);
  if (patched === current) return;
  await fs.writeFile(specPath, patched, "utf8");
}

async function syncAiSpecBackToRequestedTarget(input: {
  aiSpecPath?: string | null;
  requestedSpecPath?: string | null;
  repoRoot: string;
}) {
  const { aiSpecPath, requestedSpecPath, repoRoot } = input;
  if (!aiSpecPath || !requestedSpecPath) return;
  const requestedNormalized = requestedSpecPath.replace(/\\/g, "/").replace(/^\.?\/+/, "");
  const requestedAbs = path.isAbsolute(requestedNormalized)
    ? requestedNormalized
    : path.join(repoRoot, requestedNormalized);
  const aiAbs = path.resolve(aiSpecPath);
  const targetAbs = path.resolve(requestedAbs);
  if (aiAbs === targetAbs) return;
  try {
    const patched = await fs.readFile(aiAbs, "utf8");
    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
    await fs.writeFile(targetAbs, patched, "utf8");
    console.log(
      `[worker] synced ai-spec back to requested target: ${aiAbs.replace(/\\/g, "/")} -> ${targetAbs.replace(/\\/g, "/")}`
    );
  } catch (err) {
    console.warn("[worker] failed to sync ai-spec back to requested target", err);
  }
}

function resolveGeneratedDir(
  generatedRoot: string,
  adapterId: string,
  ownerId?: string | null,
  projectId?: string | null
) {
  const candidates = [
    ownerId && projectId ? path.join(generatedRoot, `${adapterId}-${ownerId}`, projectId) : null,
    ownerId ? path.join(generatedRoot, `${adapterId}-${ownerId}`) : null,
    projectId ? path.join(generatedRoot, adapterId, projectId) : null,
    path.join(generatedRoot, adapterId),
    generatedRoot,
  ].filter((value): value is string => Boolean(value));

  return candidates.find((candidate) => fsSync.existsSync(candidate));
}

function findAiSpecCandidate(
  work: string,
  userFolder: string,
  relInsideGen: string,
  projectId?: string | null
) {
  const userRoot = path.join(work, "testmind-generated", userFolder);
  const exact = projectId ? path.join(userRoot, projectId, relInsideGen) : null;
  if (exact && fsSync.existsSync(exact)) {
    return exact;
  }
  const direct = path.join(userRoot, relInsideGen);
  if (fsSync.existsSync(direct)) {
    return direct;
  }
  try {
    const entries = fsSync.readdirSync(userRoot, { withFileTypes: true });
    const candidates = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(userRoot, entry.name, relInsideGen))
      .filter((candidate) => fsSync.existsSync(candidate))
      .map((candidate) => ({
        candidate,
        mtimeMs: fsSync.statSync(candidate).mtimeMs,
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.candidate;
  } catch {
    return undefined;
  }
}

function stripToFeaturePath(value: string) {
  const normalized = value.replace(/\\/g, "/");
  const idx = normalized.toLowerCase().indexOf("features/");
  return idx >= 0 ? normalized.slice(idx) : normalized;
}

function extractListTitles(stdout?: string | null): string[] {
  if (!stdout) return [];
  const titles: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cleaned = line
      .replace(/\u001b\[[0-9;]*m/g, "")
      .trim();
    if (!cleaned) continue;
    if (/^Listing tests\b/i.test(cleaned)) continue;
    if (/^\d+\s+tests?\b/i.test(cleaned)) continue;
    let title = "";
    const idx = cleaned.lastIndexOf("\u203A");
    if (idx !== -1) {
      title = cleaned.slice(idx + 1).trim();
    } else {
      title = cleaned.replace(/^.*?\d+:\d+(?::\d+)?\s+/, "").trim();
    }
    if (!title) continue;
    titles.push(title);
  }
  return Array.from(new Set(titles));
}

const stripAnsi = (value?: string | null) =>
  typeof value === 'string' ? value.replace(/\u001b\[[0-9;]*m/g, '') : value ?? null;

const filterRunnerError = (value?: string | null) => {
  if (!value) return null;
  const cleaned = stripAnsi(value)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .filter((line) => !/^npm notice\b/i.test(line))
    .filter((line) => !/New major version of npm available!/i.test(line))
    .join("\n")
    .trim();
  return cleaned || null;
};

type MissingLocatorItem = {
  pagePath: string;
  bucket: LocatorBucket;
  name: string;
  stepText: string;
  suggestions: string[];
};

function extractNavTargetFromTitle(title?: string | null): string | null {
  if (!title) return null;
  const match = title.match(/Navigate\s+[^→'"-]+(?:→|->)\s+([^\s]+)/i);
  const target = match?.[1]?.trim() ?? "";
  if (!target || !target.startsWith("/")) return null;
  return target;
}

function navKeyFromPath(path: string): string {
  if (path === "/") return "nav.home";
  const cleaned = path.replace(/^\//, "");
  const kebab = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return kebab ? `nav.${kebab}` : "nav.home";
}

function navSuggestions(path: string): string[] {
  const target = path || "/";
  return Array.from(
    new Set([`a[href="${target}"]`, `a[href^="${target}"]`])
  );
}

function generateSelectorSuggestions(rawName: string): string[] {
  const candidates: string[] = [];
  const push = (value?: string) => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    candidates.push(trimmed);
  };

  const safeText = rawName?.trim();
  const looksLikeSelector = /[#.[\]=:]/.test(safeText || "");
  if (looksLikeSelector) {
    push(safeText);
  }

  if (safeText && safeText.length <= 80) {
    push(`text=${safeText.replace(/"/g, '\\"')}`);
  }

  const normalized = rawName.replace(/[^a-z0-9]/gi, "");
  if (normalized && normalized.length <= 32) {
    push(`input[name="${normalized}"]`);
    push(`input[placeholder*="${normalized}"]`);
    push(`[data-testid*="${normalized}"]`);
  }

  push("input");
  push("button");
  return Array.from(new Set(candidates));
}

function cleanLocatorArg(value: string): string {
  let raw = value.trim();
  if (raw.startsWith('/') && raw.lastIndexOf('/') > 0) {
    const lastSlash = raw.lastIndexOf('/');
    raw = raw.slice(1, lastSlash);
  }
  if (
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    raw = raw.slice(1, -1);
  }
  return raw.trim();
}

function extractLocatorExpression(message?: string | null, steps?: string[]): string | null {
  const raw = `${message ?? ''}\n${(steps ?? []).join('\n')}`;
  const locatorLine = raw.match(/Locator:\s*(.+)$/im);
  if (locatorLine?.[1]) return locatorLine[1].trim();
  const waitLine = (steps ?? []).find((line) => /waiting for /i.test(line));
  if (waitLine) {
    const match = waitLine.match(/waiting for\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  const exprMatch = raw.match(
    /(getByText\([^)]+\)|getByRole\([^)]+\)|getByLabel\([^)]+\)|getByPlaceholder\([^)]+\)|getByTestId\([^)]+\)|locator\([^)]+\))/i
  );
  return exprMatch?.[1]?.trim() ?? null;
}

function extractLocatorName(expr: string): string {
  const locatorMatch = expr.match(/locator\((.+)\)/i);
  if (locatorMatch?.[1]) return cleanLocatorArg(locatorMatch[1]);
  const textMatch = expr.match(/getByText\((.+)\)/i);
  if (textMatch?.[1]) return cleanLocatorArg(textMatch[1]);
  const roleMatch = expr.match(/getByRole\((.+)\)/i);
  if (roleMatch?.[1]) return cleanLocatorArg(roleMatch[1]);
  const labelMatch = expr.match(/getByLabel\((.+)\)/i);
  if (labelMatch?.[1]) return cleanLocatorArg(labelMatch[1]);
  const placeholderMatch = expr.match(/getByPlaceholder\((.+)\)/i);
  if (placeholderMatch?.[1]) return cleanLocatorArg(placeholderMatch[1]);
  const testIdMatch = expr.match(/getByTestId\((.+)\)/i);
  if (testIdMatch?.[1]) return cleanLocatorArg(testIdMatch[1]);
  return expr;
}

function pagePathFromTitle(title?: string | null): string {
  if (!title) return '/';
  const direct = title.match(/(?:Page loads:|Navigate)\s+([^ ]+)/i);
  if (direct?.[1]) return direct[1].trim();
  const pathMatch = title.match(/(\/[a-z0-9/_-]+)(?:\b|$)/i);
  return pathMatch?.[1]?.trim() || '/';
}

function isPageLoadTitle(title?: string | null): boolean {
  if (!title) return false;
  return /Page loads:/i.test(title);
}

function isMissingLocatorFailure(message?: string | null, steps?: string[]): boolean {
  const raw = `${message ?? ''}\n${(steps ?? []).join('\n')}`;
  if (!raw.trim()) return false;
  if (
    !/toBeVisible/i.test(raw) &&
    !/element\(s\) not found/i.test(raw) &&
    !/waiting for /i.test(raw) &&
    !/locator\.waitFor/i.test(raw)
  ) {
    return false;
  }
  return /getByText|getByRole|getByLabel|getByPlaceholder|getByTestId|locator\(/i.test(raw);
}

type LocatorHealthUpdate = {
  pagePath: string;
  bucket: "locators";
  name: string;
  selector: string;
  status: "passed" | "failed";
  reason?: string | null;
};

function buildLocatorHealthUpdates(cases: ParsedCase[]): LocatorHealthUpdate[] {
  const updates: LocatorHealthUpdate[] = [];
  for (const c of cases) {
    const locatorExpr = extractLocatorExpression(c.message ?? null, c.steps ?? []);
    if (!locatorExpr) continue;
    const selector = locatorExpr.trim();
    if (!selector) continue;
    const name = extractLocatorName(selector).trim() || selector;
    const status: "passed" | "failed" =
      c.status === "failed" || c.status === "error" ? "failed" : "passed";
    updates.push({
      pagePath: pagePathFromTitle(c.fullName ?? null),
      bucket: "locators",
      name,
      selector,
      status,
      reason: status === "failed" ? (c.message ?? null) : null,
    });
  }
  return updates;
}

type NavSuggestionAuto = {
  key: string;
  selector: string;
  sourcePath: string;
  confidence: number;
};

function buildNavSuggestionUpdates(cases: ParsedCase[]): NavSuggestionAuto[] {
  const out: NavSuggestionAuto[] = [];
  const seen = new Set<string>();
  for (const c of cases) {
    const target = extractNavTargetFromTitle(c.fullName ?? null);
    if (!target) continue;
    const key = navKeyFromPath(target);
    const selector = `a[href="${target}"]`;
    const confidence = c.status === "passed" ? 88 : 64;
    const dedupeKey = `${key}::${selector}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      key,
      selector,
      sourcePath: target,
      confidence,
    });
  }
  return out;
}

async function appendMissingLocators(
  filePath: string,
  items: MissingLocatorItem[]
): Promise<void> {
  if (!items.length) return;
  let payload: { items: MissingLocatorItem[] } = { items: [] };
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.items)) payload.items = parsed.items;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      console.error('[missing-locators] failed to read', { filePath, error: err });
    }
  }
  payload.items.push(...items);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
}

const DEFAULT_BASE_URL = process.env.TM_BASE_URL ?? process.env.BASE_URL ?? "http://localhost:4173";

export const worker = new Worker(
  'test-runs',
  async (job: Job) => {
    const { runId, payload } = job.data as { runId: string; payload?: RunPayload };

    const run = await prisma.testRun.findUnique({
      where: { id: runId },
      select: {
        project: { select: { id: true, ownerId: true, repoUrl: true, sharedSteps: true } },
        paramsJson: true,
        rerunOfId: true,
      },
    });
    if (!run) {
      throw new Error('Run not found');
    }

    if (payload?.workflowRunId) {
      const { claimWorkflowChildRun } = await import('../lib/workflow-execution-policy.js');
      if (!await claimWorkflowChildRun(prisma.testRun, runId)) return;
    } else await prisma.testRun.update({
      where: { id: runId },
      data: {
        status: TestRunStatus.running,
        startedAt: new Date(),
      },
    });

    const project = run.project;
    const runParams = (run.paramsJson as Record<string, any> | undefined) ?? undefined;
    const stagedBinding = runParams?.stagedRepair;
    const authorizeStaged = async () => {
      if (!stagedBinding) return;
      if (payload?.projectId !== project.id || !run.rerunOfId || !payload.file ||
          payload.file !== runParams?.targetSpec || payload.baseUrl !== runParams?.baseUrl ||
          payload.livePreview || payload.credentialRef || payload.adapterId !== 'playwright-ts' ||
          payload.targetPolicy !== 'test_target' || payload.localRepoRoot !== runParams?.localRepoRoot ||
          payload.genDir || payload.grepInvert || payload.grep !== runParams?.requestedGrep) {
        throw new Error('Staged verification execution payload does not match its persisted binding');
      }
      if (await redis.get(`cancel:run:${runId}`) === '1' || await redis.get(`cancel:run:${run.rerunOfId}`) === '1') throw new Error('Staged verification canceled');
      await authorizeRepairVerification({ attemptId: stagedBinding.attemptId, projectId: project.id,
        testCaseId: stagedBinding.testCaseId, originalRunId: run.rerunOfId, baseUrl: payload.baseUrl!,
        verificationRunId: runId, stagedPath: payload.file });
    };
    const adapterId =
      typeof payload?.adapterId === "string"
        ? payload.adapterId
        : typeof runParams?.adapterId === "string"
        ? runParams.adapterId
        : DEFAULT_FRAMEWORK_ID;
    const mode = payload?.mode ?? runParams?.mode ?? "regular";
    let aiMode = mode === "ai";
    const targetSpec =
      payload?.file ?? runParams?.targetSpec ?? runParams?.file ?? undefined;
    const fileTarget = targetSpec;
    const localRepoRoot =
      payload?.localRepoRoot ?? runParams?.localRepoRoot ?? undefined;
    const nonGitRepo = !isLikelyGitRepoUrl(project?.repoUrl);
    const hasAiInputs = Boolean(
      payload?.genDir ||
        payload?.file ||
        runParams?.file ||
        runParams?.targetSpec ||
        payload?.localRepoRoot ||
        runParams?.localRepoRoot
    );
    if (!aiMode && nonGitRepo && hasAiInputs) {
      aiMode = true;
      console.log("[worker] inferred ai mode from non-git repoUrl + file/genDir payload");
    }
    if (!aiMode && !project?.repoUrl) {
      throw new Error('Project repoUrl not found');
    }
    if (!aiMode && nonGitRepo) {
      throw new Error('Project repoUrl is not a git repository');
    }
    const prevLocalRepoRoot = process.env.TM_LOCAL_REPO_ROOT;
    const localRootInjected = Boolean(localRepoRoot);
    if (localRootInjected) {
      process.env.TM_LOCAL_REPO_ROOT = localRepoRoot!;
    }

    const outDir = path.join(REPORT_ROOT, 'runner-logs', runId);
    await fs.mkdir(outDir, { recursive: true });
    const cancelKey = `cancel:run:${runId}`;
    const abortController = new AbortController();
    const cancelTimer = setInterval(() => {
      if (payload?.workflowRunId) authorizedWorkflowContext(payload.workflowRunId, payload.projectId).catch(() => abortController.abort());
      redis
        .get(cancelKey)
        .then((value) => {
          if (value === "1") abortController.abort();
        })
        .catch(() => {});
    }, 2000);

    const resolveRepoRoot = () => {
      const cwd = process.cwd().replace(/\\/g, "/");
      if (cwd.endsWith("/apps/api")) return path.resolve(process.cwd(), "../..");
      if (cwd.endsWith("/apps")) return path.resolve(process.cwd(), "..");
      return process.cwd();
    };
    let work = await makeWorkdir();
    let cleanupWork = true;
    let jobBaseUrlForReporting: string | undefined;
    let egress: EgressProxy | null = null;
    if (aiMode) {
      work = localRepoRoot ?? resolveRepoRoot();
      cleanupWork = false;
    }
    try {
      const canceledEarly = await redis.get(cancelKey).catch(() => null);
      if (canceledEarly === "1") {
        if (stagedBinding) throw new Error('Staged verification canceled');
        await prisma.testRun.update({
          where: { id: runId },
          data: {
            status: TestRunStatus.failed,
            finishedAt: new Date(),
            error: "Canceled by user",
          },
        });
        return;
      }
      await authorizeStaged();
      // GitHub token if connected
      const gitAcct = await prisma.gitAccount.findFirst({
        where: { userId: project.ownerId, provider: 'github' },
        select: { token: true },
      });
      let gitToken: string | undefined;
      if (gitAcct?.token) {
        try {
          gitToken = decryptSecret(gitAcct.token);
        } catch {
          // Backward compatibility for legacy plaintext tokens.
          gitToken = gitAcct.token;
        }
      }

      // 1) Clone
      if (aiMode) {
        console.log("[worker] mode=ai; skipping clone");
      } else {
        await cloneRepo(project.repoUrl, work, gitToken);
      }

      // 2) Install deps
      if (!aiMode) {
        await installDeps(work);
      }

      // 3) Detect + run
      const framework = await detectFramework(work);
      const resultsPath = path.join(outDir, 'report.json');
      const webDir = path.join(work, 'apps', 'web');
      const runWorkdir = aiMode ? work : webDir;
      const extraGlobs: string[] = [];
      const rawGrep = payload?.grep;
      const isRegexLike = (value: string) =>
        value.startsWith("^") ||
        value.endsWith("$") ||
        value.includes("(?") ||
        value.includes("|") ||
        value.includes("\\");
      let grep = rawGrep;
      const normalizedFileTarget = fileTarget?.replace(/\\/g, "/");
      let specPath = normalizedFileTarget;
      let absSpecPath: string | undefined;
      let aiGenDirOverride: string | undefined;
      const explicitAiGeneratedDir = resolveAiGeneratedDir(payload?.genDir, runParams?.generatedDir);
      if (specPath?.startsWith("apps/web/")) {
        specPath = specPath.slice("apps/web/".length);
      }
      if (specPath) {
        const isAbs = path.isAbsolute(specPath);
        const isWebGenerated = /[\\/]+apps[\\/]+web[\\/]+testmind-generated[\\/]+/i.test(specPath);
        const exactAiTarget = aiMode ? resolveExistingAiTarget(specPath, explicitAiGeneratedDir) : null;
        let abs = exactAiTarget?.target ?? (isAbs ? specPath : path.join(runWorkdir, specPath));
        if (exactAiTarget) {
          aiGenDirOverride = exactAiTarget.testDir;
        } else if (aiMode) {
          const posix = specPath.replace(/\\/g, "/");
          const marker = "testmind-generated/";
          if (posix.includes(marker)) {
            const tail = posix.split(marker)[1];
            abs = path.join(work, "testmind-generated", tail);
          } else if (!isAbs) {
            // Only join with work for relative paths; absolute paths (e.g. curated suite dirs)
            // are already fully resolved and must not be prepended with the work dir.
            abs = path.join(work, posix);
          }
          // isAbs && no testmind-generated marker → keep abs = specPath (already set above).
          // If it's a directory (e.g. curated suite dir passed by operator-worker), use it as
          // the Playwright testDir so discovery is scoped to just that dir.
          if (isAbs && !posix.includes(marker) && fsSync.existsSync(abs) && fsSync.statSync(abs).isDirectory()) {
            aiGenDirOverride = abs;
          }
        }
        if (isAbs && isWebGenerated) {
          const relativeFromWeb = path.relative(webDir, specPath);
          const repoCandidate = path.join(work, relativeFromWeb);
          if (fsSync.existsSync(repoCandidate)) {
            abs = repoCandidate;
          }
        }
        if (!isAbs && !fsSync.existsSync(abs)) {
          const repoCandidate = path.join(work, specPath);
          if (fsSync.existsSync(repoCandidate)) {
            abs = repoCandidate;
          }
        }
        absSpecPath = abs;
        await assertNoRepairPublication(absSpecPath);
        if (aiMode && adapterId === "playwright-ts" && !exactAiTarget) {
          const posix = specPath.replace(/\\/g, "/");
          const marker = "testmind-generated/";
          const markerIdx = posix.indexOf(marker);
          if (markerIdx !== -1) {
            const tail = posix.slice(markerIdx + marker.length);
            const [userFolder, ...rest] = tail.split("/");
            const relInsideGen = rest.join("/");
            const explicitRepoRootCandidate =
              userFolder && relInsideGen
                ? findAiSpecCandidate(work, userFolder, relInsideGen, project.id)
                : null;
            const envGeneratedRoot = process.env.TM_GENERATED_ROOT
              ? path.resolve(process.env.TM_GENERATED_ROOT)
              : path.join(work, "testmind-generated");
            const resolvedGeneratedDir = resolveGeneratedDir(
              envGeneratedRoot,
              adapterId,
              project.ownerId,
              project.id
            );
            const resolvedCandidate =
              resolvedGeneratedDir && relInsideGen
                ? path.join(resolvedGeneratedDir, relInsideGen)
                : null;
            const aiSpecCandidate = [explicitRepoRootCandidate, resolvedCandidate].find(
              (candidate): candidate is string => Boolean(candidate && fsSync.existsSync(candidate))
            );
            if (aiSpecCandidate) {
              absSpecPath = aiSpecCandidate;
              aiGenDirOverride = path.dirname(aiSpecCandidate);
              if (relInsideGen) {
                aiGenDirOverride = aiSpecCandidate.slice(0, -relInsideGen.length).replace(/[\\/]+$/, "");
              }
              console.log(
                `[worker] ai-spec remap: ${abs.replace(/\\/g, "/")} -> ${aiSpecCandidate.replace(/\\/g, "/")}`
              );
            }
          }
        }
        const rel = path.relative(runWorkdir, absSpecPath).replace(/\\/g, "/");
        if (!rel.startsWith("..")) {
          extraGlobs.push(rel);
        } else if (!aiMode) {
          // For regular runs, allow absolute paths outside apps/web.
          extraGlobs.push(abs.replace(/\\/g, "/"));
        }
      }
      const loggedFile = specPath ?? normalizedFileTarget ?? fileTarget ?? "";

      // Prefer explicit payload baseUrl, then paramsJson.baseUrl, then project.repoUrl when
      // it's an app URL (not a git repo), then the environment default.
      const repoUrl = project?.repoUrl?.trim() ?? "";
      const projectAppUrl =
        !isLikelyGitRepoUrl(repoUrl) && /^https?:\/\//i.test(repoUrl) ? repoUrl : undefined;
      const jobBaseUrl =
        payload?.baseUrl ??
        (runParams?.baseUrl as string | undefined) ??
        projectAppUrl ??
        DEFAULT_BASE_URL;
      jobBaseUrlForReporting = jobBaseUrl;
      const timeoutMs = payload?.timeoutMs ?? runParams?.timeoutMs ?? 30_000;
      const extraEnv: Record<string, string> = {};
      if (payload?.workflowRunId) {
        const context = await authorizedWorkflowContext(payload.workflowRunId, payload.projectId);
        await validateWorkflowTarget(jobBaseUrl, context.environment);
        extraEnv.TM_WORKFLOW_ORIGIN = new URL(jobBaseUrl).origin;
      }
      // Suite executions and autonomous QE runs (targetPolicy=test_target) are held to the central
      // outbound policy here too, not only at admission: the resolved target is re-checked and every
      // browser connection is forced through a per-run egress proxy that re-checks each destination.
      if (payload?.targetPolicy === 'test_target' || runParams?.targetPolicy === 'test_target') {
        try { await checkTestTarget(jobBaseUrl); }
        catch (e: any) { if (e instanceof OutboundPolicyError) throw new UnrecoverableError(`Outbound policy rejected the test target: ${e.message}`); throw e; }
        if (!aiMode && adapterId === 'cucumber-js') throw new UnrecoverableError('Outbound policy: egress enforcement is only available for Playwright runs');
        egress = await startEgressProxy(stagedBinding ? { onlyOrigin: new URL(jobBaseUrl).origin } : {});
      }
      extraEnv.PW_BASE_URL = jobBaseUrl;
      extraEnv.TM_BASE_URL = jobBaseUrl;
      if (stagedBinding) {
        // A staged fixture verification must not inherit a user's saved production session.
        extraEnv.E2E_EMAIL = '';
        extraEnv.E2E_PASS = '';
        extraEnv.TM_AUTH_STORAGE = path.join(outDir, 'no-auth-state.json');
      }
      // B4: approved test credentials travel only as ProjectSecret keys; values are decrypted here,
      // for this one test process. Never logged (spawn debug prints args only, not env).
      if (payload?.credentialRef && payload?.projectId) {
        Object.assign(extraEnv, await resolveCredentialEnv(payload.projectId, payload.credentialRef, QE_AUTH_ENV));
      }
      if (aiMode) {
        extraEnv.TM_AI_MODE = "1";
        extraEnv.TM_AI_ACTION_SHOTS = process.env.TM_AI_ACTION_SHOTS ?? "1";
        const generatedRoot = process.env.TM_GENERATED_ROOT
          ? path.resolve(process.env.TM_GENERATED_ROOT)
          : path.join(work, "testmind-generated");
        let genDir = explicitAiGeneratedDir;
        if (!genDir && specPath) {
          const normalized = specPath.replace(/\\/g, "/");
          // Handle both "/testmind-generated/..." and "testmind-generated/..." (relative paths)
          const markerWithSlash = "/testmind-generated/";
          const markerStart = "testmind-generated/";
          let tail: string | null = null;
          if (normalized.startsWith(markerStart)) {
            tail = normalized.slice(markerStart.length);
          } else {
            const idx = normalized.indexOf(markerWithSlash);
            if (idx !== -1) {
              tail = normalized.slice(idx + markerWithSlash.length);
            }
          }
          if (tail) {
            const first = tail.split("/")[0];
            if (first) {
              genDir = path.join(generatedRoot, first);
            }
          }
        }
        if (!genDir) {
          genDir = generatedRoot;
        }
        if (genDir && !path.isAbsolute(genDir)) {
          genDir = path.resolve(work, genDir);
        }
        if (aiGenDirOverride) {
          genDir = aiGenDirOverride;
        }
        extraEnv.TM_TEST_DIR = genDir;
        extraEnv.TM_GENERATED_ROOT = path.dirname(genDir);
        if (absSpecPath && genDir) {
          const relToGen = path.relative(genDir, absSpecPath).replace(/\\/g, "/");
          if (!relToGen.startsWith("..") && relToGen.length > 0) {
            extraGlobs.length = 0;
            extraGlobs.push(relToGen);
          }
        }
        if (rawGrep && genDir) {
          // Keep AI selection behavior aligned with suite/test-run selection.
          // If the grep isn't already regex-like, wrap it with loose word boundaries.
          grep = isRegexLike(rawGrep) ? rawGrep : buildLooseGrepFromTitle(rawGrep);
        }
        if (!extraEnv.PW_JSON_OUTPUT) {
          extraEnv.PW_JSON_OUTPUT = resultsPath;
        }
        if (!extraEnv.PW_ALLURE_RESULTS) {
          extraEnv.PW_ALLURE_RESULTS = path.join(outDir, "allure-results");
        }
        if (!extraEnv.PW_OUTPUT_DIR) {
          extraEnv.PW_OUTPUT_DIR = path.join(outDir, "test-results");
        }
      } else {
        const generatedRoot = process.env.TM_GENERATED_ROOT
          ? path.resolve(process.env.TM_GENERATED_ROOT)
          : path.join(work, "testmind-generated");
        const generatedDir = resolveGeneratedDir(generatedRoot, adapterId, project.ownerId, project.id);
        if (generatedDir) {
          extraEnv.TM_GEN_DIR = generatedDir;
          extraEnv.TM_GENERATED_ROOT = generatedRoot;
        } else if (fsSync.existsSync(generatedRoot)) {
          extraEnv.TM_GENERATED_ROOT = generatedRoot;
        }
      }
      const livePreviewEnabled =
        payload?.livePreview ?? Boolean((runParams as any)?.livePreview);
      if (livePreviewEnabled) {
        extraEnv.TM_LIVE_PREVIEW = "1";
        extraEnv.TM_RUN_LOG_DIR = outDir;
        if (!extraEnv.PW_OUTPUT_DIR) {
          extraEnv.PW_OUTPUT_DIR = path.join(outDir, "test-results");
        }
      }
      if (!extraEnv.TM_RUN_LOG_DIR) {
        extraEnv.TM_RUN_LOG_DIR = outDir;
      }
      if (aiMode && livePreviewEnabled && adapterId === "playwright-ts" && absSpecPath) {
        await ensureAiLivePreviewInstrumentation(absSpecPath);
      }
      let exec;
      let missingDependencyPreflight = false;
      try {
        if (!aiMode && adapterId === "cucumber-js") {
          const cucumberLogLines: string[] = [];
          const generatedRoot = process.env.TM_GENERATED_ROOT
            ? path.resolve(process.env.TM_GENERATED_ROOT)
            : path.join(work, "testmind-generated");
          const genDest = resolveGeneratedDir(generatedRoot, adapterId, project.ownerId, project.id);
          if (!genDest) {
            throw new Error(`No generated specs found for ${adapterId}`);
          }

          extraEnv.TM_CUCUMBER_FEATURES_ROOT = path.join(genDest, "features");
          extraEnv.TM_CUCUMBER_REPORT_PATH = resultsPath;
          const requestedFiles = [absSpecPath ?? specPath ?? fileTarget]
            .filter((value): value is string => Boolean(value))
            .map((value) => stripToFeaturePath(value))
            .filter((value) => value.toLowerCase().endsWith(".feature"));
          if (requestedFiles.length) {
            extraEnv.TM_CUCUMBER_FILES = JSON.stringify(requestedFiles);
          }
          if (grep) {
            extraEnv.TM_CUCUMBER_GREP = grep;
          }

          const exitCode = await runAdapter({
            outRoot: genDest,
            adapterId,
            env: extraEnv,
            onLine: (line) => {
              cucumberLogLines.push(line);
            },
          });
          exec = {
            ok: exitCode === 0,
            exitCode,
            stdout: cucumberLogLines.join(""),
            stderr: "",
            resultsPath,
            framework: "none" as const,
          };
        } else {
          // Pre-execution dependency check: a spec whose local imports (./fixtures, ./pages/...)
          // do not resolve can never run. Fail fast as a setup error naming the missing modules,
          // instead of producing per-test "Cannot find module" failures that self-heal would
          // then try to "repair" by rewriting test code.
          const preflightTarget = adapterId === "playwright-ts" ? (aiGenDirOverride ?? absSpecPath) : undefined;
          const missingImports = preflightTarget ? await findMissingLocalImports(preflightTarget).catch(() => []) : [];
          if (missingImports.length) {
            missingDependencyPreflight = true;
            exec = { ok: false, exitCode: 1, stdout: "", stderr: describeMissingImports(missingImports), resultsPath: undefined, framework: "playwright" as const };
          } else {
          exec = await runTests({
            workdir: runWorkdir,
            jsonOutPath: resultsPath,
            headed: payload?.headed,
            grep,
            grepInvert: typeof payload?.grepInvert === "string" && payload.grepInvert ? payload.grepInvert : undefined,
            extraGlobs,
            baseUrl: jobBaseUrl,
            runTimeout: timeoutMs,
            abortSignal: abortController.signal,
            trace: payload?.trace,
            extraEnv,
            configPath: aiMode ? path.join(work, "tm-ai.playwright.config.mjs") : undefined,
            egressProxy: egress?.url,
          });
          }
        }
      } catch (err: any) {
        if (abortController.signal.aborted || (await redis.get(cancelKey).catch(() => null)) === "1") {
          await prisma.testRun.update({
            where: { id: runId },
            data: {
              status: TestRunStatus.failed,
              finishedAt: new Date(),
              error: "Canceled by user",
            },
          });
          return;
        }
        throw err;
      }
      if (abortController.signal.aborted || (await redis.get(cancelKey).catch(() => null)) === "1") {
        await prisma.testRun.update({
          where: { id: runId },
          data: {
            status: TestRunStatus.failed,
            finishedAt: new Date(),
            error: "Canceled by user",
          },
        });
        return;
      }

      // write logs
      await fs.writeFile(
        path.join(outDir, "stdout.txt"),
        `[worker] headful=${payload?.headed ? "true" : "false"} file=${loggedFile} grep=${grep || ""} baseUrl=${jobBaseUrl}\n${exec.stdout ?? ""}`,
        { flag: "w" }
      );
      await fs.writeFile(path.join(outDir, 'stderr.txt'), exec.stderr ?? '');

      // 4) Parse → DB
      let parsedCount = 0;
      let failed = 0;
      let passed = 0;
      let skipped = 0;
      const failureMessages: string[] = [];

      if (exec.resultsPath) {
        const cases = await parseResults(exec.resultsPath);
        const locatorHealthUpdates = buildLocatorHealthUpdates(cases);
        const navSuggestionUpdates = buildNavSuggestionUpdates(cases);
        const missingLocators: MissingLocatorItem[] = [];

        for (const c of cases) {
          if (c.status !== 'failed' && c.status !== 'error') continue;
          if (c.message) failureMessages.push(c.message);
          if (/toHaveURL/i.test(c.message ?? "")) {
            const navTarget = extractNavTargetFromTitle(c.fullName ?? null);
            if (navTarget) {
              missingLocators.push({
                pagePath: "__global_nav__",
                bucket: "locators",
                name: navKeyFromPath(navTarget),
                stepText: c.fullName ?? `Navigate to ${navTarget}`,
                suggestions: navSuggestions(navTarget),
              });
            }
          }
          if (!isMissingLocatorFailure(c.message ?? null, c.steps ?? [])) continue;
          if (isPageLoadTitle(c.fullName ?? null)) {
            const locatorExpr = extractLocatorExpression(c.message ?? null, c.steps ?? []);
            if (locatorExpr) {
              const locatorName = extractLocatorName(locatorExpr);
              missingLocators.push({
                pagePath: pagePathFromTitle(c.fullName ?? null),
                bucket: 'locators',
                name: 'pageIdentity',
                stepText: c.fullName ?? 'Page loads',
                suggestions: generateSelectorSuggestions(locatorName || 'pageIdentity'),
              });
              continue;
            }
          }
          const locatorExpr = extractLocatorExpression(c.message ?? null, c.steps ?? []);
          if (!locatorExpr) continue;
          const name = extractLocatorName(locatorExpr);
          missingLocators.push({
            pagePath: pagePathFromTitle(c.fullName ?? null),
            bucket: 'locators',
            name,
            stepText: c.steps?.join('\n') || c.fullName || name,
            suggestions: generateSelectorSuggestions(name),
          });
        }

        await appendMissingLocators(path.join(outDir, 'missing-locators.json'), missingLocators);

        await prisma.$transaction(async (db) => {
          // A staged-repair verification runs the repaired copy from an isolated folder; its result
          // belongs to the attempt's own test case, never to a new case keyed by the staging path.
          const stagedRepair = (runParams as any)?.stagedRepair as { testCaseId?: string; testTitle?: string } | undefined;
          for (const c of cases) {
            if (!c.file) continue;
            let testCase: { id: string };
            if (stagedRepair?.testCaseId) {
              if (c.fullName !== stagedRepair.testTitle) continue;
              testCase = { id: stagedRepair.testCaseId };
            } else {
              const key = `${normalizeSpecFileKey(c.file)}#${c.fullName}`.slice(0, 255);
              testCase = await db.testCase.upsert({
                where: { projectId_key: { projectId: project.id, key } },
                update: { title: c.fullName },
                create: { projectId: project.id, key, title: c.fullName },
              });
            }

            await db.testResult.create({
              data: {
                run: { connect: { id: runId } },
                testCase: { connect: { id: testCase.id } },
                status: mapStatus(c.status),
                durationMs: c.durationMs ?? null,
                message: c.message ?? null,
              },
            });

            parsedCount++;
            if (c.status === 'passed') passed++;
            else if (c.status === 'failed' || c.status === 'error') failed++;
            else skipped++;
          }

          if (locatorHealthUpdates.length || navSuggestionUpdates.length) {
            const projectRecord = await db.project.findUnique({
              where: { id: project.id },
              select: { sharedSteps: true },
            });
            const sharedSteps = (projectRecord?.sharedSteps ?? {}) as Record<string, any>;
            const locatorHealth =
              sharedSteps.locatorHealth && typeof sharedSteps.locatorHealth === "object"
                ? ({ ...(sharedSteps.locatorHealth as Record<string, any>) } as Record<string, any>)
                : ({} as Record<string, any>);
            const navSuggestions =
              sharedSteps.navSuggestions && typeof sharedSteps.navSuggestions === "object"
                ? ({ ...(sharedSteps.navSuggestions as Record<string, any[]>) } as Record<string, any[]>)
                : ({} as Record<string, any[]>);
            const now = new Date().toISOString();
            for (const item of locatorHealthUpdates) {
              const key = `${item.pagePath}::${item.bucket}::${item.name}`;
              const prev = locatorHealth[key] ?? {};
              const next = {
                pagePath: item.pagePath,
                bucket: item.bucket,
                name: item.name,
                selector: item.selector || prev.selector,
                successCount: Math.max(0, Number(prev.successCount ?? 0)),
                failCount: Math.max(0, Number(prev.failCount ?? 0)),
                lastPassedAt: prev.lastPassedAt,
                lastFailedAt: prev.lastFailedAt,
                lastFailureReason: prev.lastFailureReason,
                updatedAt: now,
                updatedBy: project.ownerId,
              };
              if (item.status === "passed") {
                next.successCount += 1;
                next.lastPassedAt = now;
              } else {
                next.failCount += 1;
                next.lastFailedAt = now;
                if (item.reason) next.lastFailureReason = item.reason.slice(0, 2000);
              }
              locatorHealth[key] = next;
            }

            for (const nav of navSuggestionUpdates) {
              const existing = Array.isArray(navSuggestions[nav.key]) ? [...navSuggestions[nav.key]] : [];
              const deduped = existing.filter((item) => item?.selector !== nav.selector);
              const entry = {
                selector: nav.selector,
                confidence: nav.confidence,
                confidenceBreakdown: [{ delta: 0, reason: "auto-captured from run title" }],
                sourcePath: nav.sourcePath,
                updatedAt: now,
                updatedBy: project.ownerId,
              };
              navSuggestions[nav.key] = [entry, ...deduped]
                .sort((a: any, b: any) => {
                  const scoreA = typeof a.confidence === "number" ? a.confidence : -1;
                  const scoreB = typeof b.confidence === "number" ? b.confidence : -1;
                  if (scoreA !== scoreB) return scoreB - scoreA;
                  return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
                })
                .slice(0, 10);
            }
            await db.project.update({
              where: { id: project.id },
              data: {
                sharedSteps: {
                  ...sharedSteps,
                  locatorHealth,
                  navSuggestions,
                  locatorMeta: {
                    ...(sharedSteps.locatorMeta ?? {}),
                    updatedAt: now,
                    updatedBy: project.ownerId,
                  },
                },
              },
            });
          }
        });
      }

      if (abortController.signal.aborted || (await redis.get(cancelKey).catch(() => null)) === "1") {
        await prisma.testRun.update({
          where: { id: runId },
          data: {
            status: TestRunStatus.failed,
            finishedAt: new Date(),
            error: "Canceled by user",
          },
        });
        return;
      }

      const ok = failed === 0 && exec.ok;
      const hasReport = await fs.stat(exec.resultsPath ?? resultsPath).then(() => true).catch(() => false);
      const failureKind = ok
        ? undefined
        : missingDependencyPreflight ? 'infrastructure' as const : playwrightFailureKind([...failureMessages, exec.stderr, exec.stdout]);
      if (ok && aiMode && adapterId === "playwright-ts" && absSpecPath && fileTarget) {
        await syncAiSpecBackToRequestedTarget({
          aiSpecPath: absSpecPath,
          requestedSpecPath: fileTarget,
          repoRoot: work,
        });
      }
      if (!ok) {
        await analyzeFailure({
          runId,
          outDir,
          stderr: exec.stderr ?? undefined,
          stdout: exec.stdout ?? undefined,
          reportPath: exec.resultsPath ?? resultsPath,
          grep,
          file: payload?.file,
          baseUrl: jobBaseUrl,
          requireEnabledFlag: !aiMode,
        });
      }
      const runRecord = await prisma.testRun.findUnique({
        where: { id: runId },
        select: { trigger: true, rerunOfId: true },
      });
      await prisma.testRun.update({
        where: { id: runId },
        data: {
          status: ok ? TestRunStatus.succeeded : TestRunStatus.failed,
          finishedAt: new Date(),
          summary: JSON.stringify({
            framework,
            baseUrl: jobBaseUrl,
            parsedCount,
            passed,
            failed,
            skipped,
            outcome: ok ? 'passed' : failureKind === 'infrastructure' ? 'error' : 'failed',
            ...(failureKind ? { failureKind } : {}),
          }),
          error: ok ? null : (filterRunnerError(exec.stderr) || 'Test command failed'),
          reportPath: hasReport ? (exec.resultsPath ?? resultsPath) : null,
          artifactsJson: runnerArtifactReferences(runId, hasReport),
        },
      });

      finalizeLatestTestState({
        runId,
        source: runRecord?.trigger === "self-heal" ? "self-heal-rerun" : "run",
      }).catch((err) => {
        console.error(`[worker] finalizeLatestTestState failed for run ${runId}`, err);
      });

      const stagedRepairParams = (runParams as any)?.stagedRepair as { attemptId?: string } | undefined;
      if (stagedRepairParams?.attemptId) {
        // Staged repair: publish only if the complete repaired test passed, then promote. The
        // generic finalize/promote/self-heal hooks below never act on a staged verification run.
        const originalRunId = runRecord?.rerunOfId;
        await finalizeStagedRepair(
          { attemptId: stagedRepairParams.attemptId, runId, summary: { passed, failed, total: parsedCount }, runOk: ok },
          {
            db: prisma as any,
            authorize: authorizeStaged,
            promote: SELF_HEAL_POLICY.liveProbe.autoPromoteEnabled && originalRunId
              ? (a) => promoteVerifiedLiveSelectors({ originalRunId, rerunId: runId, projectId: project.id, userId: project.ownerId, onlyAttemptIds: [a.id] })
              : undefined,
          }
        ).catch((err) => console.error(`[worker] staged repair finalize failed for run ${runId}`, err));
      } else {
      // A self-heal attempt only succeeds if this verification rerun passed (else repair_failed).
      if (runRecord?.trigger === "self-heal" && runRecord.rerunOfId) {
        finalizeSelfHealRerun(runRecord.rerunOfId, runParams?.requestedGrep, { passed, failed, total: parsedCount }, ok).catch((err) => {
          console.error(`[worker] self-heal verification finalize failed for run ${runId}`, err);
        });
      }

      if (!ok && failed > 0 && !Boolean((runParams as any)?.disableAutoSelfHeal)) {
        scheduleSelfHealingForRun(runId).catch((err) => {
          console.error(`[worker] failed to schedule self-heal for run ${runId}`, err);
        });
      }

      // Tier 2 auto-promote: independently gated from live-probe repair itself (see
      // policy.ts's liveProbe.autoPromoteEnabled) so "verified repairs" and "shared-locator
      // promotion" can be enabled separately. Only fires for a self-heal rerun that actually
      // passed - promoteVerifiedLiveSelectors re-derives which specific test cases the rerun
      // itself verified, it does not trust "this run succeeded" alone.
      if (ok && SELF_HEAL_POLICY.liveProbe.autoPromoteEnabled && runRecord?.trigger === "self-heal" && runRecord?.rerunOfId) {
        promoteVerifiedLiveSelectors({
          originalRunId: runRecord.rerunOfId,
          rerunId: runId,
          projectId: project.id,
          userId: project.ownerId,
        }).catch((err) => {
          console.error(`[worker] tier2 auto-promote failed for run ${runId}`, err);
        });
      }
      }
    } catch (err: any) {
      const stagedOnError = (runParams as any)?.stagedRepair as { attemptId?: string } | undefined;
      if (stagedOnError?.attemptId) {
        // A crashed or canceled verification is a failed verification: nothing is published.
        await finalizeStagedRepair(
          { attemptId: stagedOnError.attemptId, runId, summary: { passed: 0, failed: 0, total: 0 }, runOk: false },
          { db: prisma as any }
        ).catch((e) => console.error(`[worker] staged repair finalize failed for run ${runId}`, e));
      }
      if (abortController.signal.aborted || (await redis.get(cancelKey).catch(() => null)) === "1") {
        await prisma.testRun.update({
          where: { id: runId },
          data: {
            status: TestRunStatus.failed,
            finishedAt: new Date(),
            error: "Canceled by user",
          },
        });
        return;
      }
      const errorMessage = stripAnsi(err?.message ?? String(err));
      await fs.appendFile(path.join(outDir, 'stderr.txt'), `${errorMessage}\n`).catch(() => {});
      const hasReport = await fs.stat(path.join(outDir, 'report.json')).then(() => true).catch(() => false);
      await prisma.testRun.update({
        where: { id: runId },
        data: {
          status: TestRunStatus.failed,
          finishedAt: new Date(),
          error: errorMessage,
          summary: JSON.stringify({
            framework: "unknown",
            baseUrl: jobBaseUrlForReporting,
            parsedCount: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            outcome: 'error',
            failureKind: 'infrastructure',
          }),
          reportPath: hasReport ? path.join(outDir, 'report.json') : null,
          artifactsJson: runnerArtifactReferences(runId, hasReport),
        },
      });
      throw err;
    } finally {
      if (cleanupWork) {
        await rmrf(work).catch(() => {});
      }
      if (localRootInjected) {
        if (prevLocalRepoRoot === undefined) {
          delete process.env.TM_LOCAL_REPO_ROOT;
        } else {
          process.env.TM_LOCAL_REPO_ROOT = prevLocalRepoRoot;
        }
      }
      clearInterval(cancelTimer);
      await redis.del(cancelKey).catch(() => {});
      if (egress) {
        const stats = egress.stats();
        await egress.close().catch(() => {});
        // Host:port and reason only - never paths or query strings.
        await fs.writeFile(path.join(outDir, 'egress.json'), JSON.stringify({ policy: 'test_target', allowedConnections: stats.allowed, denied: stats.denied }, null, 2)).catch(() => {});
      }
    }
  },
  { connection: redis }
);

worker.on('failed', (job, err) => {
  const runId = job?.data?.runId;
  console.error(`[worker] job ${job?.id} (run ${runId ?? 'unknown'}) failed:`, err);
});

worker.on('completed', (job) => {
  const runId = job?.data?.runId;
  console.log(`[worker] job ${job?.id} (run ${runId ?? 'unknown'}) completed`);
});



/** Finalizes the self-heal attempts verified by a standalone self-heal rerun of `originalRunId`. */
async function finalizeSelfHealRerun(originalRunId: string, grep: unknown, summary: { passed: number; failed: number; total: number }, runOk: boolean) {
  const candidates = await prisma.testHealingAttempt.findMany({
    where: { runId: originalRunId, status: { in: ["succeeded", "needs_review"] } },
    select: { id: true, executionAfter: true, response: true },
  });
  const ids = candidates
    .filter((a) => a.executionAfter == null && (a.response as any)?.rerunQueued === true)
    .filter((a) => typeof grep !== "string" || !grep || (a.response as any)?.testTitle == null || (a.response as any).testTitle === grep)
    .map((a) => a.id);
  if (ids.length) await finalizeRepairVerification(prisma, ids, summary, { runSucceeded: runOk });
}
