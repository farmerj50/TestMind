// apps/api/src/routes/tests.ts
import type { FastifyInstance } from "fastify";
import { publicArtifactReferences } from '../lib/artifact-references.js';
import type { Prisma } from "@prisma/client";
import { getAuth } from "@clerk/fastify";
import { prisma } from "../prisma.js";
import { parseResults } from "../runner/result-parsers.js";
import { normalizeSharedSteps, resolveLocator } from "../testmind/runtime/locator-store.js";
import { z } from "zod";
import path from "node:path";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { execa } from "execa";
import OpenAI from "openai";
import { GENERATED_ROOT, REPORT_ROOT, ensureStorageDirs } from "../lib/storageRoots.js";
import { sendRunNotifications } from "../notifications/runNotifications.js";
import type { Step } from "../testmind/core/plan.js";
import { slugify, ensureCuratedProjectEntry, ensureWithin } from "../testmind/curated-store.js";
import { decryptSecret } from "../lib/crypto.js";
import { enqueueRun } from "../runner/queue.js";
import { DEFAULT_FRAMEWORK_ID, FRAMEWORK_IDS } from "@testmind/core/framework";

type IdParams = { id: string };
type RunLifecycleStatus = "queued" | "running" | "completed" | "failed";
type ArtifactState = "none" | "partial" | "complete";

function requireUser(req: any, reply: any) {
  const { userId } = getAuth(req);
  if (!userId) {
    reply.code(401).send({ error: "Unauthorized" });
    return null;
  }
  return userId;
}

// Resolve monorepo root (API runs from apps/api)
const REPO_ROOT = path.resolve(process.cwd(), "..", "..");
const RUNNER_PATH = path.join(REPO_ROOT, "apps", "api", "src", "runner", "bot.ts");
const RUNNER_LOGS_ROOT = path.join(REPORT_ROOT, "runner-logs");

async function writeJson(file: string, data: any) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2));
}

const PLAYWRIGHT_BROWSERS_CACHE = path.join(REPO_ROOT, "node_modules", ".cache", "ms-playwright");
const OPENAI_SECRET_KEYS = ["OPENAI_API_KEY", "OPEN_API_KEY"] as const;
const AI_SPEC_MODEL = process.env.AI_SPEC_MODEL || process.env.AGENT_MODEL || "gpt-4o-mini";

function resolveEnvOpenAiKey() {
  return process.env.OPENAI_API_KEY ?? process.env.OPEN_API_KEY ?? "";
}

async function resolveOpenAiKey(projectId?: string) {
  if (!projectId) {
    return { apiKey: resolveEnvOpenAiKey(), availableKeys: [] as string[] };
  }
  const secrets = await prisma.projectSecret.findMany({
    where: { projectId },
    select: { key: true, value: true },
  });
  const availableKeys = secrets.map((s) => s.key);
  const secret = secrets.find((s) => OPENAI_SECRET_KEYS.includes(s.key as any));
  if (!secret) {
    return { apiKey: resolveEnvOpenAiKey(), availableKeys };
  }
  try {
    return { apiKey: decryptSecret(secret.value), availableKeys };
  } catch {
    throw new Error("Failed to decrypt OPENAI_API_KEY secret. Please re-save it.");
  }
}

const firstHeaderValue = (value?: string | string[]) => {
  if (Array.isArray(value)) return value[0]?.split(",")[0]?.trim() || "";
  return value?.split(",")[0]?.trim() || "";
};

const resolvePublicBaseUrl = (req: any) => {
  const configured = (process.env.TM_PUBLIC_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const xfProto = firstHeaderValue(req.headers?.["x-forwarded-proto"]);
  const xfHost = firstHeaderValue(req.headers?.["x-forwarded-host"]);
  if (xfProto && xfHost) return `${xfProto}://${xfHost}`;
  const host = firstHeaderValue(req.headers?.host);
  const proto = (typeof req.protocol === "string" && req.protocol) || (req.raw?.socket?.encrypted ? "https" : "http");
  return host ? `${proto}://${host}` : "";
};

const normalizePathLike = (value: string) => value.replace(/\\/g, "/").replace(/^\/+/, "");

const toAbsoluteUrl = (base: string, relOrAbs: string) => {
  if (!relOrAbs) return "";
  if (/^https?:\/\//i.test(relOrAbs)) return ""; // external artifact stores are not authorized/sanitized
  const rel = relOrAbs.startsWith("/") ? relOrAbs : `/${relOrAbs}`;
  return base ? new URL(rel, `${base}/`).toString() : rel;
};

const toRunnerLogsRoutePath = (runId: string, input: string, options?: { indexHtml?: boolean }) => {
  const normalized = normalizePathLike(input);
  let routePath = normalized;
  if (routePath.startsWith("runner/runner-logs/")) {
    routePath = `/${routePath}`;
  } else if (routePath.startsWith("runner-logs/")) {
    routePath = `/runner/${routePath}`;
  } else if (routePath.startsWith("runner/")) {
    routePath = `/${routePath}`;
  } else {
    routePath = `/runner/runner-logs/${runId}/${routePath}`;
  }
  if (options?.indexHtml && !routePath.endsWith("/index.html")) {
    routePath = `${routePath.replace(/\/+$/, "")}/index.html`;
  }
  return routePath;
};

const toStaticArtifactPath = (runId: string, input: string, options?: { indexHtml?: boolean }) => {
  const normalized = normalizePathLike(input);
  let artifactPath = normalized;
  if (artifactPath.startsWith("runner/runner-logs/")) {
    artifactPath = artifactPath.slice("runner/".length);
  } else if (artifactPath.startsWith("runner/")) {
    artifactPath = artifactPath.slice("runner/".length);
  } else if (!artifactPath.startsWith("runner-logs/")) {
    artifactPath = `runner-logs/${runId}/${artifactPath}`;
  }
  let staticPath = `/_static/${artifactPath}`;
  if (options?.indexHtml && !staticPath.endsWith("/index.html")) {
    staticPath = `${staticPath.replace(/\/+$/, "")}/index.html`;
  }
  return staticPath;
};

const toLifecycleStatus = (status: string): RunLifecycleStatus => {
  if (status === "succeeded") return "completed";
  if (status === "failed") return "failed";
  if (status === "running") return "running";
  return "queued";
};

const toArtifactsState = (artifactsJson: unknown): ArtifactState => {
  if (!artifactsJson || typeof artifactsJson !== "object") return "none";
  const artifacts = artifactsJson as Record<string, unknown>;
  const keys = Object.keys(artifacts).filter((k) => typeof artifacts[k] === "string" && (artifacts[k] as string).trim());
  if (!keys.length) return "none";
  const hasReport = typeof artifacts.reportJson === "string";
  const hasAllure = typeof artifacts["allure-report"] === "string";
  return hasReport && hasAllure ? "complete" : "partial";
};

const toStructuredErrors = (run: { error?: string | null; summary?: string | null }) => {
  const out: Array<{ code: string; message: string; source: "runner" | "summary" }> = [];
  const seen = new Set<string>();
  const pushUnique = (code: string, message: string, source: "runner" | "summary") => {
    const trimmed = message.trim();
    if (!trimmed) return;
    const key = `${source}:${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ code, message: trimmed, source });
  };
  if (run.error) pushUnique("RUN_ERROR", run.error, "runner");
  if (run.summary) {
    try {
      const parsed = JSON.parse(run.summary);
      const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
      for (const value of errors) {
        if (typeof value === "string") pushUnique("SUMMARY_ERROR", value, "summary");
      }
    } catch {
      // Ignore non-JSON summaries.
    }
  }
  return out;
};

const toPublicArtifacts = (
  req: any,
  runId: string,
  artifactsJson?: Record<string, unknown> | null
) => {
  const base = resolvePublicBaseUrl(req);
  const artifacts = (artifactsJson ?? {}) as Record<string, unknown>;
  const readString = (key: string) => (typeof artifacts[key] === "string" ? String(artifacts[key]) : "");
  const reportPathRaw = readString("reportJson");
  const allureReportRaw = readString("allure-report") || readString("allure");
  const allureResultsRaw = readString("allure-results");

  const reportPath = reportPathRaw
    ? /^https?:\/\//i.test(reportPathRaw)
      ? reportPathRaw
      : toStaticArtifactPath(runId, reportPathRaw)
    : `/runner/test-runs/${runId}/report.json`;
  const allureReportPath = allureReportRaw
    ? /^https?:\/\//i.test(allureReportRaw)
      ? allureReportRaw
      : toStaticArtifactPath(runId, allureReportRaw, { indexHtml: true })
    : "";
  const allureResultsPath = allureResultsRaw
    ? /^https?:\/\//i.test(allureResultsRaw)
      ? allureResultsRaw
      : toStaticArtifactPath(runId, allureResultsRaw)
    : "";

  return {
    reportJsonUrl: toAbsoluteUrl(base, reportPath),
    allureReportUrl: allureReportPath ? toAbsoluteUrl(base, allureReportPath) : null,
    allureResultsUrl: allureResultsPath ? toAbsoluteUrl(base, allureResultsPath) : null,
    analysisUrl: toAbsoluteUrl(base, `/runner/test-runs/${runId}/analysis`),
    stdoutUrl: toAbsoluteUrl(base, `/runner/test-runs/${runId}/logs?type=stdout`),
    stderrUrl: toAbsoluteUrl(base, `/runner/test-runs/${runId}/logs?type=stderr`),
    liveEventsUrl: toAbsoluteUrl(base, `/runner/test-runs/${runId}/live`),
    runViewUrl: toAbsoluteUrl(base, `/test-runs/${runId}`),
  };
};

const withRunContract = <
  T extends { id: string; status: string; error?: string | null; summary?: string | null; artifactsJson?: unknown }
>(
  req: any,
  run: T
) => {
  // Strip paramsJson (contains full sharedSteps) — never needed by the client and causes
  // ERR_INSUFFICIENT_RESOURCES when 20 runs are returned and each carries the full locator library.
  const { paramsJson: _ignored, ...rest } = run as any;
  return {
    ...rest,
    artifactsJson: publicArtifactReferences(run.artifactsJson),
    lifecycleStatus: toLifecycleStatus(run.status),
    artifactsState: toArtifactsState(run.artifactsJson),
    errors: toStructuredErrors(run),
    publicArtifacts: toPublicArtifacts(req, run.id, (run.artifactsJson ?? null) as Record<string, unknown> | null),
  };
};

async function browsersAlreadyInstalled() {
  try {
    await fs.access(PLAYWRIGHT_BROWSERS_CACHE);
    return true;
  } catch {
    return false;
  }
}

const normalizeBaseUrl = (value?: string | null) => {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(raw)) {
    return `http://${raw}`;
  }
  return `https://${raw}`;
};

const NAV_EXPECTATION_RE =
  /\b(navigat(?:e|ed|es|ing)|redirect(?:ed|s|ing)?|land(?:ed|s|ing)?|open(?:ed|s|ing)?)\b.*\b(url|page|site|home|homepage)\b/i;

const isNavigationExpectation = (value?: string | null) =>
  NAV_EXPECTATION_RE.test((value ?? "").trim());

const parseStepLine = (line: string): Step => {
  const raw = line.trim();
  const lower = raw.toLowerCase();

  const normalizeSelector = (value: string) => {
    const v = value.trim();
    if (v.includes("<") && v.includes(">")) {
      const hrefMatch = v.match(/href\s*=\s*["']([^"']+)["']/i);
      const testIdMatch = v.match(/data-testid\s*=\s*["']([^"']+)["']/i);
      const textMatch = v.match(/>([^<]+)</);
      if (testIdMatch?.[1]) return `testid=${testIdMatch[1].trim()}`;
      if (hrefMatch?.[1]) return `css=a[href="${hrefMatch[1].trim()}"]`;
      if (textMatch?.[1]) return `text=${textMatch[1].trim()}`;
    }
    if (/^(css|xpath|text|label|role|placeholder|testid|data-testid)=/i.test(v)) return v;
    if (/^(\.|#|\[|\/\/)/.test(v)) return v; // css or xpath-ish
    return `text=${v}`;
  };

  if (raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("/")) {
    return { kind: "goto", url: raw };
  }

  const gotoMatch = raw.match(/^(go to|goto|navigate|open)\s+(.+)$/i);
  if (gotoMatch) {
    let target = gotoMatch[2]?.trim();
    if (target?.toLowerCase().startsWith("to ")) {
      target = target.slice(3).trim();
    }
    if (target) {
      const url = target.startsWith("http") || target.startsWith("/") ? target : `/${target}`;
      return { kind: "goto", url };
    }
  }

  const clickMatch = raw.match(/^(click|tap|press)\s+(.+)$/i);
  if (clickMatch) {
    const target = clickMatch[2]?.trim();
    return { kind: "click", selector: target ? normalizeSelector(target) : "text=Continue" };
  }

  const fillMatch = raw.match(/^(type|fill|enter)\s+(.+?)(?:\s+(?:with|as|to)\s+|\s*=\s*)(.+)$/i);
  if (fillMatch) {
    const field = fillMatch[2]?.trim();
    const value = fillMatch[3]?.trim();
    return { kind: "fill", selector: normalizeSelector(field || "input"), value: value || "TODO" };
  }

  const fillSimple = raw.match(/^(type|fill|enter)\s+(.+)$/i);
  if (fillSimple) {
    const field = fillSimple[2]?.trim();
    return { kind: "fill", selector: normalizeSelector(field || "input"), value: "TODO" };
  }

  const expectMatch = raw.match(/^(expect|assert|verify|see|should)\s+(.+)$/i);
  if (expectMatch) {
    const text = expectMatch[2]?.trim();
    return { kind: "expect-text", text: text || raw };
  }

  return { kind: "expect-text", text: raw };
};

async function startGeneratedRun(runId: string, projectId: string, userId: string, caseId?: string) {
  await ensureStorageDirs();
  const runDir = path.join(REPORT_ROOT, runId);
  // Avoid temp workspaces on Windows; keep runs rooted under REPORT_ROOT.
  const workspaceDir = runDir;
      const projectRecord = await prisma.project.findUnique({
        where: { id: projectId },
        select: { sharedSteps: true, ownerId: true, repoUrl: true },
      });
      const projectSharedSteps = projectRecord?.sharedSteps;
      // This legacy generated-run helper remains the stable Playwright path.
      const adapterId = DEFAULT_FRAMEWORK_ID;
  // Kick off background work (no blocking)
  (async () => {
    try {
      // 1) mark running
      await prisma.testRun.update({
        where: { id: runId },
        data: { status: "running", startedAt: new Date() },
      });

      // 2) GH-like env + payload (same as CI)
      const baseURL =
        normalizeBaseUrl((projectSharedSteps as any)?.baseUrl) ||
        normalizeBaseUrl(projectRecord?.repoUrl) ||
        normalizeBaseUrl(process.env.TM_BASE_URL) ||
        normalizeBaseUrl(process.env.TEST_BASE_URL) ||
        "http://localhost:5173";
      const prNumber = 1; // you can pass this from the client if you want
      const command = "plan+gen"; // also can be a client param

      await fs.mkdir(runDir, { recursive: true });
      await fs.mkdir(workspaceDir, { recursive: true });
      const eventPath = path.join(runDir, "event.json");
      await writeJson(eventPath, {
        issue: { number: prNumber },
        comment: { body: `/testmind ${command}` },
      });

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY ?? "owner/repo",
        GITHUB_EVENT_NAME: "issue_comment",
        GITHUB_EVENT_PATH: eventPath,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? "",
        GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? "dummy",
        TEST_BASE_URL: baseURL,
        TM_BASE_URL: baseURL,
        PW_BASE_URL: baseURL,
        RUN_TESTS: "false", // we run tests explicitly below
        LOCAL_RUN: "1", // instruct runner to skip GitHub and run locally
      };
      // Scope bot.ts's generation output by project so one project's "Generate tests"
      // run can never wipe/overwrite another project's specs (see cross-project
      // contamination fix — bot.ts previously wrote into a flat GENERATED_ROOT/{adapter}
      // folder shared by every project and every user).
      const ownerIdForSpecs = projectRecord?.ownerId ?? userId;
      const generatedProjectRoot = path.join(GENERATED_ROOT, `${adapterId}-${ownerIdForSpecs}`, projectId);
      env.TM_GENERATED_OUT_ROOT = generatedProjectRoot;
      const missingLocatorsPath = path.join(runDir, "missing-locators.json");
      await fs.rm(missingLocatorsPath, { force: true }).catch(() => {});
      env.TM_MISSING_LOCATORS_PATH = missingLocatorsPath;
      if (projectSharedSteps !== undefined) {
        env.TM_PROJECT_SHARED_STEPS = JSON.stringify(projectSharedSteps);
      } else {
        delete env.TM_PROJECT_SHARED_STEPS;
      }

      // If this run was triggered from a manual case, synthesize a simple spec so Playwright has something to run.
      let manualSpecDir: string | null = null;
      if (caseId) {
        const tc = await prisma.testCase.findUnique({
          where: { id: caseId },
          select: {
            id: true,
            key: true,
            title: true,
            preconditions: true,
            locators: true,
            steps: { orderBy: { idx: "asc" }, select: { action: true, expected: true, idx: true } },
          },
        });
        // Generate the manual spec using the same pipeline as Test Builder.
        manualSpecDir = path.join(runDir, "manual-specs");
        await fs.mkdir(manualSpecDir, { recursive: true });
        const caseTitle = tc?.title ?? "Untitled";
        const baseUrl =
          normalizeBaseUrl((projectSharedSteps as any)?.baseUrl) ||
          normalizeBaseUrl(projectRecord?.repoUrl) ||
          normalizeBaseUrl(process.env.TM_BASE_URL) ||
          normalizeBaseUrl(process.env.TEST_BASE_URL) ||
          "http://localhost:5173";
        let hasNavigatedExpected = false;
        const shouldIncludeExpected = (value?: string | null) => {
          const raw = (value ?? "").trim().toLowerCase();
          if (!raw) return false;
          if (isNavigationExpectation(raw)) {
            hasNavigatedExpected = true;
            return false;
          }
          const trivial = new Set([
            "navigated",
            "navigation complete",
            "page loaded",
            "page loads",
            "success",
            "passed",
          ]);
          if (trivial.has(raw)) {
            if (raw === "navigated" || raw.includes("navigate")) {
              hasNavigatedExpected = true;
            }
            return false;
          }
          return !trivial.has(raw);
        };
        const stepLines = (tc?.steps ?? []).flatMap((s) => {
          const lines: string[] = [];
          if (s.action?.trim()) lines.push(s.action.trim());
          if (shouldIncludeExpected(s.expected)) {
            lines.push(`expect ${s.expected.trim()}`);
          }
          return lines;
        });
        const extractUrl = (value?: string | null) => {
          const raw = (value ?? "").trim();
          if (!raw) return null;
          // preconditions is JSON (e.g. `{"sourceUrl":"...","route":"/","specPath":"..."}`) for
          // cases saved from the URL Test Builder — parse it directly rather than regex-scanning
          // the raw string, which otherwise swallows the rest of the JSON (no whitespace between
          // JSON.stringify'd fields) into what should have been just the URL.
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.sourceUrl === "string" && parsed.sourceUrl.trim()) {
              return parsed.sourceUrl.trim();
            }
          } catch {
            // not JSON — fall through to free-text extraction below
          }
          const baseMatch = raw.match(/base\s*url\s*[:=]\s*([^\s]+)/i);
          if (baseMatch?.[1]) return baseMatch[1].trim();
          // Stop at JSON/free-text punctuation as well as whitespace, so a URL embedded in a
          // larger string (JSON or prose) doesn't swallow trailing content.
          const urlMatch = raw.match(/https?:\/\/[^\s")}\],]+/i);
          if (urlMatch?.[0]) return urlMatch[0].replace(/[.,]$/, "");
          return null;
        };
        const preconditionUrl = extractUrl(tc?.preconditions as any);
        const stepUrl = stepLines.map(extractUrl).find(Boolean) as string | undefined;
        const baseUrlFromSteps = normalizeBaseUrl(stepUrl || preconditionUrl || "");
        const effectiveBaseUrl = baseUrlFromSteps || baseUrl;
        const isBaseUrlDirective = (line: string) => /base\s*url\s*[:=]/i.test(line);
        const filteredStepLines = stepLines.filter((line) => !isBaseUrlDirective(line));
        let parsedSteps: Step[] = filteredStepLines.length ? filteredStepLines.map(parseStepLine) : [];
        // Cases saved from the URL Test Builder never populate the TestCase.steps relation
        // (free-text action/expected pairs) — their steps live as a structured Step[] JSON blob
        // in `locators` instead. Without this fallback every such case synthesizes down to a
        // single bare `goto` with no other steps and no assertion (the "no steps yet" fallback
        // below never triggers because the goto line makes `lines` non-empty).
        if (parsedSteps.length === 0 && tc?.locators) {
          try {
            const fromLocators = JSON.parse(tc.locators);
            if (Array.isArray(fromLocators) && fromLocators.every((s) => s && typeof s.kind === "string")) {
              parsedSteps = fromLocators as Step[];
            }
          } catch {
            // locators isn't a Step[] blob (e.g. a plain selector map) — ignore
          }
        }

        const toSimpleAction = (step: Step) => {
          const selector = (step as any).selector as string | undefined;
          const isText = selector?.startsWith("text=");
          const isLabel = selector?.startsWith("label=");
          const isPlaceholder = selector?.startsWith("placeholder=");
          const isRole = selector?.startsWith("role=");
          const isTestId = selector?.startsWith("testid=") || selector?.startsWith("data-testid=");
          const stripPrefix = (s: string, prefix: string) => s.slice(prefix.length);
          switch (step.kind) {
            case "goto":
              return `    await page.goto(${JSON.stringify(step.url)});`;
            case "click": {
              if (selector) {
                if (isText) {
                  return `    await page.getByText(${JSON.stringify(stripPrefix(selector, "text="))}).first().click();`;
                }
                if (isRole) {
                  return `    await page.getByRole(${JSON.stringify(stripPrefix(selector, "role=") as any)}).first().click();`;
                }
                if (isTestId) {
                  const id = stripPrefix(selector, selector.startsWith("testid=") ? "testid=" : "data-testid=");
                  return `    await page.getByTestId(${JSON.stringify(id)}).click();`;
                }
                return `    await page.locator(${JSON.stringify(selector)}).first().click();`;
              }
              return `    await page.getByText("Continue").first().click();`;
            }
            case "fill": {
              const raw = selector || "input";
              if (isLabel) {
                return `    await page.getByLabel(${JSON.stringify(stripPrefix(raw, "label="))}).fill(${JSON.stringify(step.value)});`;
              }
              if (isPlaceholder) {
                return `    await page.getByPlaceholder(${JSON.stringify(stripPrefix(raw, "placeholder="))}).fill(${JSON.stringify(step.value)});`;
              }
              return `    await page.locator(${JSON.stringify(raw)}).fill(${JSON.stringify(step.value)});`;
            }
            case "expect-text":
              return `    await expect(page.getByText(${JSON.stringify(step.text)}).first()).toBeVisible();`;
            case "expect-visible":
              return `    await expect(page.locator(${JSON.stringify(step.selector)}).first()).toBeVisible();`;
            case "upload":
              return `    await page.locator(${JSON.stringify(step.selector)}).setInputFiles(${JSON.stringify(step.path)});`;
            default:
              return `    // TODO: unsupported step`;
          }
        };

        const lines: string[] = [];
        const hasGoto = parsedSteps.some((s) => s.kind === "goto");
        if (!hasGoto) {
          lines.push(`    await page.goto(${JSON.stringify(effectiveBaseUrl)});`);
        }
        for (const step of parsedSteps) {
          lines.push(toSimpleAction(step));
        }
        if (hasNavigatedExpected) {
          const gotoStep = parsedSteps.find((s) => s.kind === "goto") as Step | undefined;
          if (gotoStep?.kind === "goto") {
            const url = /^https?:\/\//i.test(gotoStep.url)
              ? gotoStep.url
              : new URL(gotoStep.url, effectiveBaseUrl).toString();
            lines.push(`    await expect(page).toHaveURL(${JSON.stringify(url)});`);
          } else {
            lines.push(`    await expect(page).toHaveURL(${JSON.stringify(effectiveBaseUrl)});`);
          }
        }
        if (!lines.length) {
          lines.push(`    await page.goto(${JSON.stringify(effectiveBaseUrl)});`);
          lines.push(`    await expect(page).toHaveTitle(/.+/);`);
        }

        const fileBase = `manual-${slugify(caseTitle) || "case"}`;
        const spec = `import { test, expect } from "@playwright/test";

test(${JSON.stringify(caseTitle)}, async ({ page }) => {
${lines.join("\n")}
});
`;

        await fs.mkdir(generatedProjectRoot, { recursive: true });
        await fs.writeFile(path.join(manualSpecDir, `${fileBase}.spec.ts`), spec, "utf8");
        await fs.writeFile(path.join(generatedProjectRoot, `${fileBase}.spec.ts`), spec, "utf8");
      } else {
        // 3) run your generator — bot.ts writes directly into generatedProjectRoot
        // (via TM_GENERATED_OUT_ROOT above), so this project's specs can never be
        // clobbered by, or clobber, another project's generation.
        await execa("pnpm", ["tsx", RUNNER_PATH], {
          cwd: REPO_ROOT,
          env,
          stdio: "inherit",
        });
        const webGeneratedProjectRoot = path.join(
          REPO_ROOT, "apps", "web", "testmind-generated", `${adapterId}-${userId}`, projectId
        );
        await fs.rm(webGeneratedProjectRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(webGeneratedProjectRoot, { recursive: true });
        await fs.cp(generatedProjectRoot, webGeneratedProjectRoot, { recursive: true }).catch(() => {});
      }
      // Ensure at least one spec exists in the run folder to avoid "No tests found"
      if (!manualSpecDir) {
        manualSpecDir = path.join(runDir, "manual-specs");
        await fs.mkdir(manualSpecDir, { recursive: true });
        const specPath = path.join(manualSpecDir, "smoke.spec.ts");
        await fs.writeFile(
          specPath,
          `import { test, expect } from "@playwright/test";
test("smoke", async ({ page }) => {
  await page.goto(process.env.TEST_BASE_URL || "http://localhost:5173");
  expect(true).toBeTruthy();
});`,
          "utf8"
        );
      }

      // 4) author a tiny CI config that points only to the manual specs for this run
      const workspaceManualDir = manualSpecDir ? path.resolve(manualSpecDir) : "";

      const ciConfigPath = path.join(workspaceDir, "tm-ci.playwright.config.ts");
      const ciConfig = `
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  projects: [
    ${manualSpecDir ? `{ name: 'manual', testDir: './manual-specs' }` : ""}
  ].filter(Boolean),
  reporter: 'html',
  use: { baseURL: process.env.TEST_BASE_URL || 'http://localhost:5173' },
});
`;
      await fs.writeFile(ciConfigPath, ciConfig);

      // Absolute test dirs (avoid empty suite due to relative paths)
        const manualDir = manualSpecDir ? workspaceManualDir : "";
      const esc = (p: string) => p.replace(/\\/g, "/");

      // 5) ensure browsers are installed (reuse existing workspace version when available)
      const skipBrowserInstall =
        env.LOCAL_RUN === "1" || process.env.SKIP_PLAYWRIGHT_INSTALL === "1";
      if (skipBrowserInstall) {
        console.log("[startGeneratedRun] skipping Playwright install (local run)");
      } else {
        const alreadyInstalled = await browsersAlreadyInstalled();
        if (alreadyInstalled) {
          console.log("[startGeneratedRun] Playwright browsers already installed, reusing cache");
        } else {
          await execa("pnpm", ["exec", "playwright", "install", "--with-deps"], {
            cwd: REPO_ROOT,
            env,
            stdio: "inherit",
          });
        }
      }

      // 6) run tests to produce 'playwright-report/'
      try {
        const projects: string[] = [];
        if (manualDir) {
          projects.push(`{ name: 'manual', testDir: '${esc(manualDir)}' }`);
        }
        if (!caseId) {
          // Project-scoped dirs are checked first — the shared adapter-user dir (no
          // projectId) can hold another project's specs left over from the legacy
          // /tm/generate debug route, so it's only a last-resort fallback.
          const generatedDirCandidates = [
            path.join(REPO_ROOT, "apps", "web", "testmind-generated", `${adapterId}-${userId}`, projectId),
            path.join(GENERATED_ROOT, `${adapterId}-${userId}`, projectId),
            path.join(REPO_ROOT, "apps", "web", "testmind-generated", `${adapterId}-${userId}`),
            path.join(GENERATED_ROOT, `${adapterId}-${userId}`),
          ];
          const generatedDir = generatedDirCandidates.find((p) => {
            try { return fsSync.existsSync(p); } catch { return false; }
          }) ?? null;
          if (generatedDir) {
            projects.push(`{ name: 'generated', testDir: '${esc(generatedDir)}' }`);
          }
        }

        const configContent = `
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  projects: [
    ${projects.join(",\n    ")}
  ],
  reporter: [
    ['list'],
    ['json', { outputFile: '${esc(path.join(runDir, "report.json"))}' }],
    ['html', { open: 'never' }],
  ],
  use: { baseURL: process.env.TM_BASE_URL || process.env.TEST_BASE_URL || 'http://localhost:5173' },
  workers: (() => {
    const raw = process.env.PW_WORKERS;
    if (!raw) return '50%';
    if (raw.endsWith('%')) return raw;
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : '50%';
  })(),
});
`;
      await fs.writeFile(ciConfigPath, configContent, "utf8");

        try {
          await execa("pnpm", ["exec", "playwright", "test", "-c", ciConfigPath], {
            cwd: REPO_ROOT,
            env,
            stdio: "pipe",
          });
        } catch (err: any) {
          const stdout = err?.stdout ?? "";
          const stderr = err?.stderr ?? err?.message ?? String(err);
          await fs.writeFile(path.join(runDir, "stdout.txt"), String(stdout), { flag: "a" });
          await fs.writeFile(path.join(runDir, "stderr.txt"), String(stderr), { flag: "a" });
          // Exit code 1 = some tests failed — the run completed normally, fall through to parse report.json.
          // Any other exit code (2 = config error, 126/127 = not found, etc.) is a real crash.
          if (err?.exitCode !== 1) throw err;
        }
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (msg.includes("No tests found")) {
          await prisma.testRun.update({
            where: { id: runId },
            data: {
              status: "succeeded",
              finishedAt: new Date(),
              summary: "No tests found; generation completed",
            },
          });
          return;
        }
        throw e;
      }

      // 6b) parse JSON report and persist results for UI
      const reportPath = path.join(runDir, "report.json");
      const cases = await parseResults(reportPath).catch(() => []);
      if (cases.length) {
        const repoRootPosix = REPO_ROOT.replace(/\\/g, "/");
        const runDirPosix = runDir.replace(/\\/g, "/");
        await prisma.$transaction(async (db) => {
          for (const c of cases) {
            let file = (c.file || "unknown").replace(/\\/g, "/");
            if (file.startsWith(repoRootPosix)) file = file.slice(repoRootPosix.length + 1);
            if (file.startsWith(runDirPosix)) file = file.slice(runDirPosix.length + 1);
            file = file.replace(/^\/+/, "");
            const key = `${file}#${c.fullName}`.slice(0, 255);

            const testCase = await db.testCase.upsert({
              where: { projectId_key: { projectId, key } },
              update: { title: c.fullName },
              create: { projectId, key, title: c.fullName },
            });

            await db.testResult.create({
              data: {
                run: { connect: { id: runId } },
                testCase: { connect: { id: testCase.id } },
                status: c.status,
                durationMs: c.durationMs ?? null,
                message: c.message ?? null,
              },
            });
          }
        });
      }

      // 7) update DB with locations the UI can use
      const failedCount = cases.filter((c) => c.status === "failed" || c.status === "error").length;
      await prisma.testRun.update({
        where: { id: runId },
        data: {
          status: failedCount > 0 ? "failed" : "succeeded",
          finishedAt: new Date(),
          summary: cases.length
            ? `Run complete. Parsed ${cases.length} tests.`
            : "Run complete, but no tests were parsed (check config/spec output).",
          reportPath: "playwright-report/index.html", // relative to repo root
          artifactsJson: JSON.stringify({
            generatedDirs: manualDir ? [path.relative(REPO_ROOT, manualDir)] : [],
            reportDir: "playwright-report",
            jsonReport: path.relative(REPO_ROOT, reportPath),
          }),
        },
      });
      sendRunNotifications(runId).catch((err) => {
        console.error(`[notifications] run ${runId} failed`, err);
      });
    } catch (e) {
      console.error("[startGeneratedRun] failed", { runId, projectId, error: e });
      // Use shortMessage if available (ExecaError) to avoid storing full Playwright stdout in the error field.
      const errText = ((e as any)?.shortMessage || (e as any)?.message || String(e)).slice(0, 1000);
      await prisma.testRun.update({
        where: { id: runId },
        data: {
          status: "failed",
          finishedAt: new Date(),
          error: errText,
        },
      });
      sendRunNotifications(runId).catch((err) => {
        console.error(`[notifications] run ${runId} failed`, err);
      });
    }
  })();
}

const stepsSchema = z
  .array(
    z.object({
      action: z.string().min(1),
      expected: z.string().min(1),
    })
  )
  .optional();

const tagsSchema = z.array(z.string().trim()).optional();

export async function testRoutes(app: FastifyInstance) {
  //
  // -------------------- RUNS (generated tests) --------------------
  //
  app.post<{ Params: IdParams }>("/projects/:id/test-runs", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      adapterId: z.enum(FRAMEWORK_IDS).optional(),
    });
    const parsed = Body.safeParse(req.body ?? {});

  const projectId = req.params.id;
    const adapterId = parsed.success ? parsed.data.adapterId ?? DEFAULT_FRAMEWORK_ID : DEFAULT_FRAMEWORK_ID;

    // ensure the project belongs to the signed-in user
    const project = await prisma.project.findFirst({
      where: { id: projectId, ownerId: userId },
      select: { id: true, sharedSteps: true },
    });
    if (!project) return reply.code(404).send({ error: "Project not found" });

    // create a run record
    const run = await prisma.testRun.create({
      data: {
        projectId,
        status: "queued",
        trigger: "user",
        paramsJson: {
          ...(project?.sharedSteps ? { sharedSteps: project.sharedSteps } : {}),
          adapterId,
        },
      },
    });
    const updatedRun = await prisma.testRun.update({
      where: { id: run.id },
      data: {
        summary:
          adapterId === DEFAULT_FRAMEWORK_ID
            ? `Generate tests (run ${run.id})`
            : `Queued ${adapterId} run (${run.id})`,
      },
    });

    if (adapterId === DEFAULT_FRAMEWORK_ID) {
      await startGeneratedRun(updatedRun.id, projectId, userId);
    } else {
      await enqueueRun(updatedRun.id, {
        projectId,
        adapterId,
        mode: "regular",
      }, { kind: "root", actor: { type: "user", id: userId }, origin: "manual" });
    }

    return reply.send({ run: withRunContract(req, updatedRun) });
  });

  // List runs for a project
  app.get<{ Params: IdParams }>("/projects/:id/test-runs", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const projectId = req.params.id;
    const project = await prisma.project.findFirst({
      where: { id: projectId, ownerId: userId },
      select: { id: true },
    });
    if (!project) return reply.code(404).send({ error: "Project not found" });

    const runs = await prisma.testRun.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    return reply.send({ runs: runs.map((run) => withRunContract(req, run)) });
  });

  app.get<{
    Params: { projectId: string; runId: string };
  }>("/projects/:projectId/test-runs/:runId/missing-locators", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const { projectId, runId } = req.params;
    const project = await prisma.project.findFirst({
      where: { id: projectId, ownerId: userId },
      select: { id: true, sharedSteps: true },
    });
    if (!project) return reply.code(404).send({ error: "Project not found" });

    const run = await prisma.testRun.findFirst({
      where: { id: runId, projectId },
      select: { id: true },
    });
    if (!run) return reply.code(404).send({ error: "Run not found" });

    const missingLocatorsCandidates = [
      path.join(RUNNER_LOGS_ROOT, runId, "missing-locators.json"),
      path.join(REPORT_ROOT, runId, "missing-locators.json"),
    ];
    let missingLocators: any[] = [];
    for (const missingLocatorsPath of missingLocatorsCandidates) {
      try {
        const raw = await fs.readFile(missingLocatorsPath, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.items)) {
          missingLocators = parsed.items;
          break;
        }
      } catch (error: any) {
        if (error?.code && error.code !== "ENOENT") {
          console.error("[missing-locators] failed to read", { runId, projectId, error });
          return reply.code(500).send({ error: "Failed to read missing locators" });
        }
      }
    }

    const locatorStore = normalizeSharedSteps(project.sharedSteps ?? {});
    const filtered = missingLocators.filter((item) => {
      const result = resolveLocator(locatorStore, item.pagePath, item.bucket, item.name);
      return !result.selector;
    });

    reply.send({ missingLocators: filtered });
  });

  //
  // -------------------- TEST SUITES --------------------
  //
  app.get("/tests/suites", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const { projectId } = (req.query ?? {}) as { projectId?: string };
    if (!projectId) return reply.code(400).send({ error: "projectId required" });

    // Ensure project ownership
    const ownerOk = await prisma.project.findFirst({
      where: { id: projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(404).send({ error: "Project not found" });

    const suites = await prisma.testSuite.findMany({
      where: { projectId },
      orderBy: [{ parentId: "asc" }, { order: "asc" }, { name: "asc" }],
      select: { id: true, name: true, parentId: true, order: true },
    });

    reply.send({ suites });
  });

  app.post("/tests/suites", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      projectId: z.string().min(1),
      name: z.string().min(1),
      parentId: z.string().optional(),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    // Ownership check
    const ownerOk = await prisma.project.findFirst({
      where: { id: parsed.data.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(404).send({ error: "Project not found" });

    const suite = await prisma.testSuite.create({
      data: {
        projectId: parsed.data.projectId,
        name: parsed.data.name,
        parentId: parsed.data.parentId ?? undefined,
      },
    });
    reply.code(201).send({ suite });
  });

  app.patch<{ Params: { id: string } }>("/tests/suites/:id", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      name: z.string().min(1).optional(),
      parentId: z.string().nullable().optional(),
      order: z.number().int().optional(),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const existing = await prisma.testSuite.findUnique({
      where: { id: req.params.id },
      select: { projectId: true },
    });
    if (!existing) return reply.code(404).send({ error: "Suite not found" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: existing.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    const suite = await prisma.testSuite.update({
      where: { id: req.params.id },
      data: parsed.data as any,
      select: { id: true, name: true, parentId: true, order: true },
    });
    reply.send({ suite });
  });

  app.delete<{ Params: { id: string } }>("/tests/suites/:id", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const existing = await prisma.testSuite.findUnique({
      where: { id: req.params.id },
      select: { projectId: true },
    });
    if (!existing) return reply.code(404).send({ error: "Suite not found" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: existing.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    await prisma.testSuite.delete({ where: { id: req.params.id } });
    reply.code(204).send();
  });

  //
  // -------------------- TEST CASES --------------------
  //
  app.get("/tests/cases", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const { projectId, suiteId, curatedSuiteId, q, status, priority, type, tag } = (req.query ?? {}) as {
      projectId?: string;
      suiteId?: string;
      curatedSuiteId?: string;
      q?: string;
      status?: string;
      priority?: string;
      type?: string;
      tag?: string;
    };
    if (!projectId) return reply.code(400).send({ error: "projectId required" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(404).send({ error: "Project not found" });

    const cases = await prisma.testCase.findMany({
      where: {
        projectId,
        ...(curatedSuiteId
          ? { curatedSuiteId }
          : suiteId
          ? { suiteId }
          : {}),
        // When status filter is provided use exact match; otherwise exclude archived
        ...(status ? { status: status as any } : { status: { not: "archived" } }),
        ...(priority ? { priority: priority as any } : {}),
        ...(type ? { type: type as any } : {}),
        ...(tag ? { tags: { has: tag } } : {}),
        title: q ? { contains: q, mode: "insensitive" } : undefined,
      },
      orderBy: [{ updatedAt: "desc" }],
      select: {
        id: true,
        key: true,
        title: true,
        status: true,
        priority: true,
        type: true,
        suiteId: true,
        curatedSuiteId: true,
        updatedAt: true,
        tags: true,
        // Exposes an already-existing column (VR.3B writes it when persisting a security
        // regression test) so the QA Agent workspace's Coverage tab can find these TestCases
        // without a new endpoint. No new behavior.
        securityFindingId: true,
      },
    });

    reply.send({ cases });
  });

  // ── Static-segment routes must come BEFORE /tests/cases/:id ──────────────────

  app.get("/tests/cases/export", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const { projectId, suiteId, curatedSuiteId, q, status, priority, type, tag } = (req.query ?? {}) as {
      projectId?: string; suiteId?: string; curatedSuiteId?: string;
      q?: string; status?: string; priority?: string; type?: string; tag?: string;
    };
    if (!projectId) return reply.code(400).send({ error: "projectId required" });

    const ownerOk = await prisma.project.findFirst({ where: { id: projectId, ownerId: userId }, select: { id: true } });
    if (!ownerOk) return reply.code(404).send({ error: "Project not found" });

    const cases = await prisma.testCase.findMany({
      where: {
        projectId,
        ...(curatedSuiteId ? { curatedSuiteId } : suiteId ? { suiteId } : {}),
        ...(status ? { status: status as any } : { status: { not: "archived" } }),
        ...(priority ? { priority: priority as any } : {}),
        ...(type ? { type: type as any } : {}),
        ...(tag ? { tags: { has: tag } } : {}),
        title: q ? { contains: q, mode: "insensitive" } : undefined,
      },
      orderBy: [{ updatedAt: "desc" }],
      select: { key: true, title: true, status: true, priority: true, type: true, tags: true, preconditions: true, suiteId: true },
    });

    function csvField(v: string | null | undefined): string {
      const s = (v ?? "").replace(/"/g, '""');
      return /[",\n\r]/.test(s) ? `"${s}"` : s;
    }

    const header = ["key", "title", "status", "priority", "type", "tags", "preconditions", "suiteId"];
    const rows = cases.map((c) =>
      [c.key, c.title, c.status, c.priority, c.type, (c.tags ?? []).join("|"), c.preconditions ?? "", c.suiteId ?? ""]
        .map(csvField).join(",")
    );
    const csv = [header.join(","), ...rows].join("\n");

    reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="cases-${projectId}.csv"`)
      .send(csv);
  });

  app.post("/tests/cases/bulk", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      projectId: z.string().min(1),
      ids: z.array(z.string().min(1)).min(1).max(100),
      action: z.enum(["setStatus", "setPriority", "moveSuite", "delete"]),
      value: z.string().optional(),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { projectId, ids, action, value } = parsed.data;

    const ownerOk = await prisma.project.findFirst({ where: { id: projectId, ownerId: userId }, select: { id: true } });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    const count = await prisma.testCase.count({ where: { id: { in: ids }, projectId } });
    if (count !== ids.length) return reply.code(400).send({ error: "One or more case IDs do not belong to this project" });

    let updated = 0;
    if (action === "setStatus") {
      const r = await prisma.testCase.updateMany({ where: { id: { in: ids } }, data: { status: value as any } });
      updated = r.count;
    } else if (action === "setPriority") {
      const r = await prisma.testCase.updateMany({ where: { id: { in: ids } }, data: { priority: value as any } });
      updated = r.count;
    } else if (action === "moveSuite") {
      const r = await prisma.testCase.updateMany({ where: { id: { in: ids } }, data: { suiteId: value ?? null } });
      updated = r.count;
    } else if (action === "delete") {
      // Permanent delete — "Archive" (setStatus) already covers the soft-delete case, so
      // this actually removes the cases. Same FK cleanup order as DELETE /tests/cases/:id.
      const [, , , , r] = await prisma.$transaction([
        prisma.testHealingAttempt.deleteMany({ where: { testCaseId: { in: ids } } }),
        prisma.testResult.deleteMany({ where: { testCaseId: { in: ids } } }),
        prisma.testStep.deleteMany({ where: { caseId: { in: ids } } }),
        prisma.testCaseRun.deleteMany({ where: { caseId: { in: ids } } }),
        prisma.testCase.deleteMany({ where: { id: { in: ids } } }),
      ]);
      updated = r.count;
    }

    reply.send({ updated });
  });

  app.post("/tests/cases/import", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const StepSchema = z.object({ action: z.string().min(1), expected: z.string().min(1) });
    const CaseSchema = z.object({
      title: z.string().min(1),
      priority: z.enum(["low", "medium", "high"]).optional(),
      type: z.enum(["functional", "regression", "security", "accessibility", "other"]).optional(),
      status: z.enum(["draft", "active", "archived"]).optional(),
      tags: z.array(z.string()).optional(),
      preconditions: z.string().optional(),
      steps: z.array(StepSchema).optional(),
    });
    const Body = z.object({
      projectId: z.string().min(1),
      suiteId: z.string().optional(),
      cases: z.array(CaseSchema).min(1).max(500),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { projectId, suiteId, cases } = parsed.data;

    const ownerOk = await prisma.project.findFirst({ where: { id: projectId, ownerId: userId }, select: { id: true } });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    await prisma.$transaction(async (tx) => {
      for (const c of cases) {
        const tc = await tx.testCase.create({
          data: {
            projectId,
            ...(suiteId ? { suiteId } : {}),
            title: c.title,
            priority: c.priority ?? "medium",
            type: c.type ?? "functional",
            status: c.status ?? "draft",
            tags: c.tags ?? [],
            preconditions: c.preconditions,
          },
        });
        if (c.steps?.length) {
          await tx.testStep.createMany({
            data: c.steps.map((s, i) => ({ caseId: tc.id, idx: i, action: s.action, expected: s.expected })),
          });
        }
      }
    });

    reply.code(201).send({ created: cases.length });
  });

  app.get<{ Params: { id: string } }>("/tests/cases/:id", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const tc = await prisma.testCase.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        projectId: true,
        suiteId: true,
        key: true,
        title: true,
        status: true,
        priority: true,
        type: true,
        tags: true,
        preconditions: true,
        locators: true,
        lastAiSyncAt: true,
        updatedAt: true,
        steps: {
          orderBy: { idx: "asc" },
          select: { id: true, idx: true, action: true, expected: true },
        },
        runs: {
          orderBy: { createdAt: "desc" },
          take: 20,
          select: { id: true, status: true, note: true, createdAt: true, userId: true },
        },
      },
    });
    if (!tc) return reply.code(404).send({ error: "Case not found" });

    const project = await prisma.project.findFirst({
      where: { id: tc.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!project) return reply.code(404).send({ error: "Case not found" });

    reply.send({ case: tc });
  });

  app.post("/tests/cases", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      projectId: z.string().min(1),
      title: z.string().min(1),
      suiteId: z.string().optional(),
      priority: z.enum(["low", "medium", "high"]).optional(),
      type: z
        .enum(["functional", "regression", "security", "accessibility", "other"])
        .optional(),
      status: z.enum(["draft", "active", "archived"]).optional(),
      tags: tagsSchema,
      preconditions: z.string().optional(),
      steps: stepsSchema,
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const ownerOk = await prisma.project.findFirst({
      where: { id: parsed.data.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(404).send({ error: "Project not found" });

    const { steps, ...casePayload } = parsed.data;
    const { projectId, suiteId, ...caseFields } = casePayload;

    const created = await prisma.$transaction(async (tx) => {
      const tc = await tx.testCase.create({
        data: {
          project: { connect: { id: projectId } },
          title: caseFields.title,
          suite: suiteId ? { connect: { id: suiteId } } : undefined,
          priority: caseFields.priority,
          status: caseFields.status,
          type: caseFields.type,
          tags: caseFields.tags ?? undefined,
          preconditions: caseFields.preconditions ?? undefined,
        },
      });
      if (steps && steps.length) {
        await tx.testStep.createMany({
          data: steps.map((s, i) => ({
            caseId: tc.id,
            idx: i,
            action: s.action,
            expected: s.expected,
          })),
        });
      }
      return tc;
    });

    reply.code(201).send({ case: created });
  });

  app.patch<{ Params: { id: string } }>("/tests/cases/:id", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      title: z.string().min(1).optional(),
      suiteId: z.string().nullable().optional(),
      status: z.enum(["draft", "active", "archived"]).optional(),
      priority: z.enum(["low", "medium", "high"]).optional(),
      type: z.enum(["functional", "regression", "security", "accessibility", "other"]).optional(),
      tags: tagsSchema,
      preconditions: z.string().optional().nullable(),
      locators: z.string().optional().nullable(),
      steps: stepsSchema,
      lastAiSyncAt: z.coerce.date().optional(),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const caseRecord = await prisma.testCase.findUnique({
      where: { id: req.params.id },
      select: { projectId: true },
    });
    if (!caseRecord) return reply.code(404).send({ error: "Case not found" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: caseRecord.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    const { steps, ...casePayload } = parsed.data;

    const updated = await prisma.$transaction(async (tx) => {
      const updateData: Prisma.TestCaseUpdateInput = {};
      if (casePayload.title) updateData.title = casePayload.title;
      if (casePayload.priority) updateData.priority = casePayload.priority;
      if (casePayload.status) updateData.status = casePayload.status;
      if (casePayload.type) updateData.type = casePayload.type;
      if (casePayload.tags !== undefined) updateData.tags = casePayload.tags;
      if (casePayload.preconditions !== undefined) updateData.preconditions = casePayload.preconditions;
      if (casePayload.locators !== undefined) updateData.locators = casePayload.locators;
      if (casePayload.suiteId !== undefined) {
        updateData.suite = casePayload.suiteId
          ? { connect: { id: casePayload.suiteId } }
          : { disconnect: true };
      }

      const tc = await tx.testCase.update({
        where: { id: req.params.id },
        data: updateData,
        select: {
          id: true,
          key: true,
          title: true,
          status: true,
          priority: true,
          type: true,
          suiteId: true,
          updatedAt: true,
          tags: true,
          preconditions: true,
          locators: true,
          lastAiSyncAt: true,
        },
      });

      if (steps) {
        await tx.testStep.deleteMany({ where: { caseId: tc.id } });
        if (steps.length) {
          await tx.testStep.createMany({
            data: steps.map((s, i) => ({
              caseId: tc.id,
              idx: i,
              action: s.action,
              expected: s.expected,
            })),
          });
        }
      }

      return tc;
    });

    reply.send({ case: updated });
  });

  app.delete<{ Params: { id: string } }>("/tests/cases/:id", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const caseRecord = await prisma.testCase.findUnique({
      where: { id: req.params.id },
      select: { projectId: true },
    });
    if (!caseRecord) return reply.code(404).send({ error: "Case not found" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: caseRecord.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    // None of TestResult/TestHealingAttempt/TestStep/TestCaseRun cascade on delete, so a
    // bare testCase.delete() fails with a P2003 foreign key violation as soon as the case
    // has any run history. Clean up dependents first, in FK order (healing attempts
    // reference testResult, so they must go before results).
    await prisma.$transaction([
      prisma.testHealingAttempt.deleteMany({ where: { testCaseId: req.params.id } }),
      prisma.testResult.deleteMany({ where: { testCaseId: req.params.id } }),
      prisma.testStep.deleteMany({ where: { caseId: req.params.id } }),
      prisma.testCaseRun.deleteMany({ where: { caseId: req.params.id } }),
      prisma.testCase.delete({ where: { id: req.params.id } }),
    ]);
    reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/tests/cases/:id/duplicate", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const source = await prisma.testCase.findUnique({
      where: { id: req.params.id },
      select: {
        projectId: true, suiteId: true, title: true, priority: true,
        type: true, status: true, tags: true, preconditions: true, locators: true,
        steps: { orderBy: { idx: "asc" }, select: { action: true, expected: true } },
      },
    });
    if (!source) return reply.code(404).send({ error: "Case not found" });

    const ownerOk = await prisma.project.findFirst({ where: { id: source.projectId, ownerId: userId }, select: { id: true } });
    if (!ownerOk) return reply.code(403).send({ error: "Forbidden" });

    const newCase = await prisma.$transaction(async (tx) => {
      const tc = await tx.testCase.create({
        data: {
          projectId: source.projectId,
          ...(source.suiteId ? { suiteId: source.suiteId } : {}),
          title: `${source.title} (copy)`,
          priority: source.priority,
          type: source.type,
          status: source.status,
          tags: source.tags,
          preconditions: source.preconditions ?? undefined,
          locators: source.locators ?? undefined,
        },
      });
      if (source.steps.length) {
        await tx.testStep.createMany({
          data: source.steps.map((s, i) => ({ caseId: tc.id, idx: i, action: s.action, expected: s.expected })),
        });
      }
      return tc;
    });

    reply.code(201).send({ case: newCase });
  });

  //
  // -------------------- MANUAL RUNS --------------------
  //
  app.get<{ Params: { id: string } }>("/tests/cases/:id/runs", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const tc = await prisma.testCase.findUnique({
      where: { id: req.params.id },
      select: { id: true, projectId: true },
    });
    if (!tc) return reply.code(404).send({ error: "Case not found" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: tc.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(404).send({ error: "Case not found" });

    const runs = await prisma.testCaseRun.findMany({
      where: { caseId: tc.id },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    reply.send({ runs });
  });

  app.post<{ Params: { id: string } }>("/tests/cases/:id/runs", async (req, reply) => {
    const userId = requireUser(req, reply);
    if (!userId) return;

    const Body = z.object({
      status: z.enum(["passed", "failed", "skipped", "error"]),
      note: z.string().optional(),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const tc = await prisma.testCase.findUnique({
      where: { id: req.params.id },
      select: { id: true, projectId: true },
    });
    if (!tc) return reply.code(404).send({ error: "Case not found" });

    const ownerOk = await prisma.project.findFirst({
      where: { id: tc.projectId, ownerId: userId },
      select: { id: true },
    });
    if (!ownerOk) return reply.code(404).send({ error: "Case not found" });

    const run = await prisma.testCaseRun.create({
      data: {
        caseId: tc.id,
        status: parsed.data.status,
        note: parsed.data.note,
        userId,
      },
    });

    reply.code(201).send({ run });
  });

  //
  // -------------------- AI HOOK --------------------
  //
  app.post<{ Params: { id: string } }>(
    "/tests/cases/:id/generate-playwright",
    async (req, reply) => {
      const userId = requireUser(req, reply);
      if (!userId) return;

      const tc = await prisma.testCase.findUnique({
        where: { id: req.params.id },
        select: { id: true, projectId: true, title: true },
      });
      if (!tc) return reply.code(404).send({ error: "Case not found" });

      const ownerOk = await prisma.project.findFirst({
        where: { id: tc.projectId, ownerId: userId },
        select: { id: true, sharedSteps: true },
      });
      if (!ownerOk) return reply.code(404).send({ error: "Case not found" });

      const run = await prisma.testRun.create({
        data: {
          projectId: tc.projectId,
          status: "queued",
          summary: `Generate Playwright for case "${tc.title}"`,
          paramsJson: ownerOk?.sharedSteps ? { sharedSteps: ownerOk.sharedSteps } : undefined,
        },
      });
      const updatedRun = await prisma.testRun.update({
        where: { id: run.id },
        data: { summary: `Generate Playwright for case "${tc.title}" (run ${run.id})` },
      });

      await prisma.testCase.update({
        where: { id: tc.id },
        data: { lastAiSyncAt: new Date() },
      });

      await startGeneratedRun(updatedRun.id, tc.projectId, userId, tc.id);

      reply.code(202).send({ runId: updatedRun.id });
    }
  );

  // AI-generate a Playwright spec for a manual case and save to curated.
  app.post<{ Params: { id: string } }>(
    "/tests/cases/:id/ai-generate-spec",
    async (req, reply) => {
      const userId = requireUser(req, reply);
      if (!userId) return;

      const tc = await prisma.testCase.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          projectId: true,
          title: true,
          preconditions: true,
          locators: true,
          steps: { orderBy: { idx: "asc" }, select: { action: true, expected: true, idx: true } },
        },
      });
      if (!tc) return reply.code(404).send({ error: "Case not found" });

      const project = await prisma.project.findFirst({
        where: { id: tc.projectId, ownerId: userId },
        select: { id: true, name: true, sharedSteps: true, repoUrl: true },
      });
      if (!project) return reply.code(404).send({ error: "Case not found" });

      const { apiKey, availableKeys } = await resolveOpenAiKey(project.id);
      if (!apiKey) {
        return reply.code(400).send({
          error:
            `OPENAI_API_KEY is required. Add it under Integrations > Secrets for this project. Keys found: ${
              availableKeys.length ? availableKeys.join(", ") : "none"
            }`,
        });
      }

      const extractUrl = (value?: string | null) => {
        const raw = (value ?? "").trim();
        if (!raw) return null;
        const baseMatch = raw.match(/base\s*url\s*[:=]\s*([^\s]+)/i);
        if (baseMatch?.[1]) return baseMatch[1].trim();
        const urlMatch = raw.match(/https?:\/\/[^\s)]+/i);
        if (urlMatch?.[0]) return urlMatch[0].replace(/[.,]$/, "");
        return null;
      };

      const baseUrl =
        normalizeBaseUrl(extractUrl(tc.preconditions as any) || "") ||
        normalizeBaseUrl((project.sharedSteps as any)?.baseUrl) ||
        normalizeBaseUrl(project.repoUrl) ||
        normalizeBaseUrl(process.env.TM_BASE_URL) ||
        normalizeBaseUrl(process.env.TEST_BASE_URL) ||
        "http://localhost:5173";

      const steps = (tc.steps ?? []).map((s, idx) => ({
        idx: idx + 1,
        action: s.action?.trim() || "",
        expected: s.expected?.trim() || "",
      }));

      const systemPrompt = [
        "You are an expert QA automation engineer.",
        "Generate a Playwright test in TypeScript using @playwright/test.",
        "Return ONLY the code. No markdown, no backticks.",
        "Single test per file.",
      ].join("\n");

      const userPrompt = [
        `Test title: ${tc.title}`,
        `Base URL: ${baseUrl}`,
        "Steps (action + expected):",
        JSON.stringify(steps, null, 2),
        ...(tc.locators?.trim()
          ? ["", "Locator hints (use these selectors when they match the target element):", tc.locators.trim()]
          : []),
        "",
        "Rules:",
        "- Use page.goto() for navigation.",
        "- If action contains a selector or HTML snippet, prefer a stable locator (href, data-testid, text).",
        "- If locator hints are provided, use them directly instead of inferring selectors.",
        "- If expected is 'navigated' or similar, assert URL with expect(page).toHaveURL(...).",
        "- Keep it minimal and deterministic. No extra setup or shared steps.",
      ].join("\n");

      const openai = new OpenAI({ apiKey });
      const completion = await openai.chat.completions.create({
        model: AI_SPEC_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.2,
      });

      let content = completion.choices?.[0]?.message?.content?.trim() || "";
      if (!content) {
        return reply.code(500).send({ error: "AI did not return a spec" });
      }
      content = content.replace(/^```[a-z]*\s*/i, "").replace(/```$/i, "").trim();
      // Guard against common bad assertions like "enduser navigates to url".
      const badNavRegex =
        /expect\(\s*page\.getByText\(\s*["']\s*end\s*user(?:\s+is)?\s+navigat(?:es|ed|e|ing)\s+to\s+url\s*["']\s*\)\.first\(\)\s*\)\.toBeVisible\(\s*\)\s*;/gi;
      if (badNavRegex.test(content)) {
        content = content.replace(badNavRegex, `await expect(page).toHaveURL(${JSON.stringify(baseUrl)});`);
      }
      if (!content.includes("import") || !content.includes("test(")) {
        return reply.code(500).send({ error: "AI response did not look like a Playwright spec" });
      }

      const projectSlug = slugify(project.name ?? project.id);
      const caseSlug = slugify(tc.title || "case");
      const rootRel = `project-${project.id}/${projectSlug}`;
      const { root } = ensureCuratedProjectEntry(project.id, project.name, rootRel);
      let fileName = `${caseSlug}.spec.ts`;
      let destAbs = path.join(root, fileName);
      if (fsSync.existsSync(destAbs)) {
        fileName = `${caseSlug}-${Date.now()}.spec.ts`;
        destAbs = path.join(root, fileName);
      }
      ensureWithin(root, destAbs);
      await fs.mkdir(path.dirname(destAbs), { recursive: true });
      await fs.writeFile(destAbs, content, "utf8");

      // Mirror AI-generated spec into generated storage so it appears under Generated Playwright suites.
      const generatedProjectRoot = path.join(GENERATED_ROOT, `${DEFAULT_FRAMEWORK_ID}-${userId}`, project.id);
      const generatedAbs = path.join(generatedProjectRoot, fileName);
      ensureWithin(generatedProjectRoot, generatedAbs);
      await fs.mkdir(generatedProjectRoot, { recursive: true });
      await fs.writeFile(generatedAbs, content, "utf8");

      const curatedPath = path.posix.join(
        "testmind-curated",
        rootRel.replace(/\\/g, "/"),
        fileName
      );
      const generatedPath = path.posix.join(
        "testmind-generated",
        `${DEFAULT_FRAMEWORK_ID}-${userId}`,
        project.id,
        fileName
      );

      return reply.send({ fileName, curatedPath, generatedPath, preview: content });
    }
  );
}
