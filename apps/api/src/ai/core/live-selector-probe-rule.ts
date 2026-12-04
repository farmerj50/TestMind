// apps/api/src/ai/core/live-selector-probe-rule.ts
//
// Tier 2 repair: when a generated test hit a "// Missing locator ..." placeholder (Tier 1's
// deterministic rules found nothing to do with it), try resolving a real selector against
// the live public page before falling through to the LLM (Tier 3). See the plan for the
// full Tier 1 -> Tier 2 -> Tier 3 model. This module owns turning AiExecutionContext into
// probe inputs and probe outputs into a patch — the actual browser mechanics live in
// testmind/runtime/live-page-probe.ts and are observational-only.
import type { AiExecutionContext } from "./types.js";
import {
  findSelectedTestBlock,
  replaceSelectedTestBlock,
  type RuleRepairResult,
} from "./repair-executor.js";
import { withTimeout } from "./repair-policy.js";
import {
  looksAuthGated,
  probeSelectorCandidates,
  semanticMatch,
  type ProbeTarget,
} from "../../testmind/runtime/live-page-probe.js";
import { fieldIdentifierTokens, generateSelectorSuggestions } from "../../testmind/adapters/playwright-ts/generator.js";
import type { LocatorBucket, PendingLocatorPromotion } from "../../lib/locator-promotion.js";

export type { PendingLocatorPromotion };

export type LiveSelectorProbeOptions = {
  navigationTimeoutMs?: number;
  perCandidateTimeoutMs?: number;
  totalBudgetMs?: number;
  maxSitesPerAttempt?: number;
};

const DEFAULT_MAX_SITES_PER_ATTEMPT = 4;
// Small buffer over the probe's own internal budget, so a rare hang inside browser launch
// (which starts the internal deadline clock but isn't itself timeout-wrapped) can't block
// executeRepairAttempt indefinitely.
const OUTER_TIMEOUT_BUFFER_MS = 3000;

const MISSING_LOCATOR_COMMENT_RE =
  /\/\/ Missing locator (\w+)\.(\S+?) on (\S+?); add it to shared locators and rerun generation\./;

export type ExtractedSite = {
  kind: "fill" | "click";
  rawSelectorText: string;
  bucket: LocatorBucket;
  name: string;
  pagePath: string;
  commentText: string;
};

/**
 * Splits a test block on its `test.step(...)` boundaries and, for each step whose title is
 * "N. Fill <selector>" or "N. Click <selector>" (the exact format generator.ts's
 * describeStep emits) and whose body contains a missing-locator placeholder, extracts what's
 * needed to probe and repair it. Mirrors generator.ts's own emission format exactly rather
 * than guessing at a shape.
 */
function extractMissingLocatorSites(blockText: string): ExtractedSite[] {
  const sites: ExtractedSite[] = [];
  const stepStartRe = /await test\.step\((".*?(?<!\\)")\s*,\s*async/g;
  const starts: Array<{ index: number; titleJson: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = stepStartRe.exec(blockText))) {
    starts.push({ index: m.index, titleJson: m[1] });
  }

  for (let i = 0; i < starts.length; i++) {
    const chunkStart = starts[i].index;
    const chunkEnd = i + 1 < starts.length ? starts[i + 1].index : blockText.length;
    const chunk = blockText.slice(chunkStart, chunkEnd);

    let title: string;
    try {
      title = JSON.parse(starts[i].titleJson);
    } catch {
      continue;
    }
    const titleMatch = title.match(/^\d+\.\s*(Fill|Click)\s+(.+)$/);
    if (!titleMatch) continue;

    const commentMatch = chunk.match(MISSING_LOCATOR_COMMENT_RE);
    if (!commentMatch) continue;

    sites.push({
      kind: titleMatch[1].toLowerCase() as "fill" | "click",
      rawSelectorText: titleMatch[2],
      bucket: commentMatch[1] as LocatorBucket,
      name: commentMatch[2],
      pagePath: commentMatch[3],
      commentText: commentMatch[0],
    });
  }

  return sites;
}

// generateSelectorSuggestions ends with bare "input" and "button" as last resorts for a
// human-reviewed suggestions file. They identify nothing, so they are never acceptable repair
// candidates: a repair that lands on "the first button on the page" can click any control.
const GENERIC_FALLBACK_CANDIDATES = new Set(["input", "button"]);

export function repairCandidates(site: Pick<ExtractedSite, "name" | "rawSelectorText">): string[] {
  return generateSelectorSuggestions(site.name, site.rawSelectorText, undefined)
    .filter((c) => !GENERIC_FALLBACK_CANDIDATES.has(c.trim().toLowerCase()));
}

/** Who the step meant to act on, from the original step only. */
export function siteIdentity(site: Pick<ExtractedSite, "name" | "rawSelectorText">): NonNullable<ProbeTarget["identity"]> {
  const raw = site.rawSelectorText.trim();
  const tokens = [...fieldIdentifierTokens(raw)];
  if (/^[\w-]+$/.test(raw)) tokens.push(raw);
  tokens.push(site.name);
  return { tokens: [...new Set(tokens)], originalSelector: raw };
}

/**
 * A fill value may come only from the original test specification or authorized test data. The
 * legacy placeholder steps this rule repairs do not carry their value (the generator dropped it), and
 * no authorized test-data source is wired in, so by default nothing is recovered and any fill step
 * makes the whole repair decline. Values are never guessed.
 */
export type FillValueResolver = (site: Pick<ExtractedSite, "pagePath" | "bucket" | "name" | "rawSelectorText">) => string | null;

function buildPageUrl(baseUrl: string, pagePath: string): string | null {
  try {
    return new URL(pagePath, baseUrl).toString();
  } catch {
    return null;
  }
}

function logMetric(event: string, detail?: Record<string, unknown>) {
  console.log(`[self-heal] tier2: ${event}`, detail ?? {});
}

export type LiveSelectorProbeDeps = {
  /** Injectable for tests; defaults to the real browser-driving implementation. */
  probe?: typeof probeSelectorCandidates;
  /** Authorized test-data source for fill values. Default: none (fill steps decline). */
  resolveFillValue?: FillValueResolver;
};

function decline(pagePath: string, reason: string): null {
  logMetric("live_probe_declined", { pagePath, reason });
  return null;
}

export async function tryLiveSelectorProbeRepair(
  context: AiExecutionContext,
  options?: LiveSelectorProbeOptions,
  deps: LiveSelectorProbeDeps = {}
): Promise<RuleRepairResult | null> {
  const probe = deps.probe ?? probeSelectorCandidates;
  if (!context.evidence.failureClasses.includes("missing_locator_comment")) return null;
  const baseUrl = context.job?.baseUrl;
  if (!baseUrl) return null;

  const specContent = context.specContent;
  if (!specContent) return null;
  const selectedBlock = findSelectedTestBlock(specContent, context.failure.testTitle);
  if (!selectedBlock) return null;

  const allSites = extractMissingLocatorSites(selectedBlock.block);
  if (allSites.length === 0) return null;

  const sharedPagePath = allSites[0].pagePath;
  if (looksAuthGated(sharedPagePath)) {
    logMetric("live_probe_skipped_auth", { pagePath: sharedPagePath });
    return null;
  }

  // All or nothing: every placeholder in the failing test must be repairable in this attempt. A
  // placeholder left behind is a silent no-op step, so a "partly repaired" test can pass without
  // doing what it claims - that is never reported as a repair.
  if (allSites.some((s) => s.pagePath !== sharedPagePath)) return decline(sharedPagePath, "placeholders span more than one page");
  const maxSites = options?.maxSitesPerAttempt ?? DEFAULT_MAX_SITES_PER_ATTEMPT;
  if (allSites.length > maxSites) return decline(sharedPagePath, `more placeholders (${allSites.length}) than one attempt may repair (${maxSites})`);
  const sites = allSites;
  const blockPlaceholders = (selectedBlock.block.match(new RegExp(MISSING_LOCATOR_COMMENT_RE.source, "g")) ?? []).length;
  if (blockPlaceholders !== sites.length) return decline(sharedPagePath, "a placeholder is outside a recognised Fill/Click step");

  // Fill values come only from the original specification or authorized test data; never guessed.
  const resolveFillValue = deps.resolveFillValue ?? (() => null);
  const fillValues = new Map<ExtractedSite, string>();
  for (const site of sites.filter((s) => s.kind === "fill")) {
    const value = resolveFillValue(site);
    if (typeof value !== "string") return decline(sharedPagePath, `no authorized value for fill step ${site.bucket}.${site.name}`);
    fillValues.set(site, value);
  }

  const pageUrl = buildPageUrl(baseUrl, sharedPagePath);
  if (!pageUrl) return null;

  const targets: ProbeTarget[] = sites.map((site) => ({
    key: `${site.bucket}.${site.name}`,
    kind: site.kind,
    candidates: repairCandidates(site),
    identity: siteIdentity(site),
  }));
  if (targets.some((t) => t.candidates.length === 0)) return decline(sharedPagePath, "a step has no specific selector candidate");

  const totalBudgetMs = options?.totalBudgetMs;
  logMetric("live_probe_attempted", { pagePath: sharedPagePath, sites: sites.length });

  const outcome = await withTimeout(
    probe(pageUrl, targets, {
      navigationTimeoutMs: options?.navigationTimeoutMs,
      perCandidateTimeoutMs: options?.perCandidateTimeoutMs,
      totalBudgetMs,
    }),
    (totalBudgetMs ?? 12000) + OUTER_TIMEOUT_BUFFER_MS
  ).catch(() => null);

  if (!outcome) {
    logMetric("live_probe_timeout", { pagePath: sharedPagePath });
    return null;
  }
  if (!outcome.ok) {
    if (outcome.authGated) logMetric("live_probe_skipped_auth", { pagePath: sharedPagePath, reason: outcome.reason });
    else logMetric("live_probe_navigation_failed", { pagePath: sharedPagePath, reason: outcome.reason });
    return null;
  }

  let nextBlock = selectedBlock.block;
  const resolved: Array<{ site: ExtractedSite; selector: string; matchCount: number; semantic: { identity: string; role: string } }> = [];

  for (const site of sites) {
    const target = targets.find((t) => t.key === `${site.bucket}.${site.name}`)!;
    const result = outcome.results.find((r) => r.key === target.key);
    if (!result?.selectedSelector) return decline(sharedPagePath, `unresolved: ${target.key}`);
    // Re-check what the probe reported (defence in depth; the probe is injectable).
    if (result.matchCount !== 1) return decline(sharedPagePath, `ambiguous: ${target.key} matched ${result.matchCount}`);
    if (!result.element) return decline(sharedPagePath, `no element description for ${target.key}`);
    const verdict = semanticMatch(site.kind, result.selectedSelector, result.element, target.identity);
    if ("reason" in verdict) return decline(sharedPagePath, `semantic mismatch for ${target.key}: ${verdict.reason}`);

    // No .first(): the selector matched exactly one element, and if that ever stops being true the
    // repaired test must fail loudly (strict mode) rather than act on whichever element comes first.
    const locator = `page.locator(${JSON.stringify(result.selectedSelector)})`;
    const replacement = site.kind === "fill"
      ? `await ${locator}.fill(${JSON.stringify(fillValues.get(site))});`
      : `await ${locator}.click();`;

    const withPatch = nextBlock.replace(site.commentText, replacement);
    if (withPatch === nextBlock) return decline(sharedPagePath, `placeholder text not found for ${target.key}`);
    nextBlock = withPatch;
    resolved.push({ site, selector: result.selectedSelector, matchCount: 1, semantic: { identity: verdict.identity, role: verdict.role } });
  }
  if (MISSING_LOCATOR_COMMENT_RE.test(nextBlock)) return decline(sharedPagePath, "a placeholder remains after patching");

  logMetric("live_probe_selector_found", { pagePath: sharedPagePath, resolvedCount: resolved.length });

  // Every resolved locator is unique AND semantically verified; promotion still waits for the
  // complete repaired test to pass verification (see staged-repair.ts).
  const pendingLocatorPromotion: PendingLocatorPromotion[] = resolved.map((r) => ({
    projectId: context.scope.projectId,
    pagePath: sharedPagePath,
    bucket: r.site.bucket,
    name: r.site.name,
    selector: r.selector,
    fallbacks: [],
    matchCount: r.matchCount,
    semanticVerified: true,
  }));
  const sideEffectSteps = resolved.filter((r) => r.site.kind === "click").map((r) => `${r.site.bucket}.${r.site.name}`);

  logMetric("live_probe_patch_generated", { resolvedCount: resolved.length, promotable: pendingLocatorPromotion.length });

  return {
    kind: "rule",
    patchedSpec: replaceSelectedTestBlock(specContent, selectedBlock, nextBlock),
    summary: `Proposed live-probe repair for ${resolved.length} step(s); pending verification`,
    note: "rule-based live-selector-probe",
    fixType: "rule_fixed",
    fixDetails: {
      tier: "live-probe",
      requiresStagedVerification: true,
      // Values typed by the repair, all from the authorized resolver; checked again before publication.
      authorizedFillValues: [...fillValues.values()],
      healingAttemptId: context.job.attemptId,
      testCaseId: context.job.testCaseId,
      pagePath: sharedPagePath,
      sideEffectSteps,
      resolved: resolved.map((r) => ({ name: r.site.name, bucket: r.site.bucket, kind: r.site.kind, selector: r.selector, matchCount: r.matchCount, semantic: r.semantic, valueSource: r.site.kind === "fill" ? "authorized" : undefined })),
      pendingLocatorPromotion,
    },
  };
}
