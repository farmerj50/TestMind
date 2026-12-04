// apps/api/src/testmind/runtime/live-page-probe.ts
//
// Tier 2 self-heal repair mechanics: given a real page URL and a list of candidate
// selectors, find out which candidate actually resolves on the live page today. This
// module is deliberately observational-only — see the ObservablePage type below, which
// structurally has no click/fill/press/submit methods, so calling code cannot accidentally
// interact with the page even by mistake. The probe never learns whether a selector "works"
// in the sense of successfully submitting a form; it only learns whether the selector exists,
// is visible, and how many elements it matches. Whether the resulting patched test actually
// passes is decided later, by the normal self-heal rerun — this module has no opinion on that.
import { chromium, type Page } from "playwright";
import { validateUrl } from "../../lib/safe-fetch.js";
import { AUTH_PATH_RE } from "../../routes/url-inspector.js";

export type ProbeTargetKind = "fill" | "click";

export type ProbeTarget = {
  key: string;
  kind: ProbeTargetKind;
  candidates: string[];
  /**
   * Who the step meant to act on: identifiers taken from the original step (test id, name, id,
   * aria-label, placeholder or a bare identifier) plus the original selector itself. A candidate is
   * accepted only when the single element it matches carries one of these identities AND is the
   * right kind of control for the operation. Uniqueness alone is never enough.
   */
  identity?: { tokens: string[]; originalSelector?: string | null };
};

/** Read-only description of the single element a candidate matched. */
export type ElementDescription = {
  tag: string;
  type: string | null;
  role: string | null;
  accessibleName: string | null;
  testId: string | null;
  name: string | null;
  id: string | null;
  ariaLabel: string | null;
  label: string | null;
  placeholder: string | null;
  text: string | null;
  hasHref: boolean;
  contentEditable: boolean;
  editable: boolean;
  enabled: boolean;
  visible: boolean;
};

export type ProbeCandidateResult = {
  key: string;
  selectedSelector: string | null;
  matchCount: number | null;
  attemptedSelectors: string[];
  /** Present when a candidate was accepted: the element it matched and why it qualified. */
  element?: ElementDescription;
  semantic?: { verified: true; identity: string; role: string };
  /** Candidates that resolved but were refused (ambiguous or semantically wrong), with reasons. */
  rejected?: Array<{ selector: string; reason: string }>;
};

// ── Semantic acceptance (pure; shared by the probe and the repair rule) ──────────────────────
const NON_TEXT_INPUT_TYPES = new Set(["checkbox", "radio", "submit", "button", "reset", "image", "file", "hidden", "range", "color"]);
const CLICKABLE_ROLES = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"]);

/** Explicit role, else the implicit ARIA role of the common form/interactive elements. */
export function effectiveRole(d: Pick<ElementDescription, "tag" | "type" | "role" | "hasHref" | "contentEditable">): string | null {
  if (d.role) return d.role.trim().toLowerCase().split(/\s+/)[0] || null;
  const type = (d.type ?? "").toLowerCase();
  switch (d.tag) {
    case "button": return "button";
    case "a": return d.hasHref ? "link" : null;
    case "textarea": return "textbox";
    case "select": return "combobox";
    case "input":
      if (["submit", "button", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "search") return "searchbox";
      if (NON_TEXT_INPUT_TYPES.has(type)) return null;
      return "textbox";
    default:
      return d.contentEditable ? "textbox" : null;
  }
}

const normIdent = (v: string | null | undefined) => (v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Decide whether the single element a candidate matched is the control the step intended.
 * Operation: a fill needs an enabled, editable text field; a click needs an enabled control with a
 * clickable role. Identity: the candidate is the step's own original selector, or one of the element's
 * identifying attributes (test id, name, id, aria-label, label, placeholder, accessible name) equals or
 * contains an identifier from the original step.
 */
export function semanticMatch(
  kind: ProbeTargetKind,
  selector: string,
  d: ElementDescription,
  identity: ProbeTarget["identity"]
): { ok: true; identity: string; role: string } | { ok: false; reason: string } {
  if (!d.visible) return { ok: false, reason: "element not visible" };
  if (!d.enabled) return { ok: false, reason: "element disabled" };
  const role = effectiveRole(d);
  if (kind === "fill") {
    const textField = role === "textbox" || role === "searchbox";
    if (!d.editable || !textField) {
      return { ok: false, reason: `fill target is not an editable text field (<${d.tag}${d.type ? ` type=${d.type}` : ""}>, role ${role ?? "none"})` };
    }
  } else if (!role || !CLICKABLE_ROLES.has(role)) {
    return { ok: false, reason: `click target is not a clickable control (<${d.tag}>, role ${role ?? "none"})` };
  }
  const original = identity?.originalSelector?.trim();
  if (original && original === selector.trim()) return { ok: true, identity: "original selector", role: role ?? "" };
  const tokens = (identity?.tokens ?? []).map(normIdent).filter((t) => t.length >= 3);
  if (!tokens.length) return { ok: false, reason: "no target identity to verify against" };
  const attrs: Array<[string, string | null]> = [
    ["data-testid", d.testId], ["name", d.name], ["id", d.id], ["aria-label", d.ariaLabel],
    ["label", d.label], ["placeholder", d.placeholder], ["accessible name", d.accessibleName],
  ];
  for (const [attr, value] of attrs) {
    const v = normIdent(value);
    if (v && tokens.some((t) => v === t || v.includes(t))) return { ok: true, identity: attr, role: role ?? "" };
  }
  return { ok: false, reason: "element identity does not match the step's target" };
}

export type ProbeOutcome =
  | { ok: true; authGated: false; finalUrl: string; results: ProbeCandidateResult[] }
  | { ok: false; authGated: boolean; reason: string };

export type ProbeOptions = {
  navigationTimeoutMs?: number;
  perCandidateTimeoutMs?: number;
  totalBudgetMs?: number;
  /**
   * Passed straight through to validateUrl's SSRF guard. Left unset in production so the
   * guard's own defaults (reject loopback/private/link-local, https-only, both
   * overridable only via env vars) apply. Tests pass these explicitly to probe a local
   * http fixture server without touching global env state.
   */
  allowPrivateHosts?: boolean;
  allowHttp?: boolean;
};

const DEFAULT_NAVIGATION_TIMEOUT_MS = 8000;
const DEFAULT_PER_CANDIDATE_TIMEOUT_MS = 900; // matches findFirstWorkingLocator's runtime default
const DEFAULT_TOTAL_BUDGET_MS = 12000;

/** Fail-closed auth-gate heuristic, shared with url-inspector.ts's identical check. */
export function looksAuthGated(urlOrPath: string): boolean {
  try {
    const pathname = urlOrPath.startsWith("http")
      ? new URL(urlOrPath).pathname
      : urlOrPath;
    return AUTH_PATH_RE.test(pathname);
  } catch {
    return AUTH_PATH_RE.test(urlOrPath);
  }
}

/**
 * The only surface candidate-checking code can see. No click/fill/press/type/check/
 * selectOption/etc — those simply aren't present on this type, so the observational
 * contract is enforced by the compiler, not by convention.
 */
type ObservablePage = {
  locatorVisible(selector: string, timeoutMs: number): Promise<boolean>;
  locatorCount(selector: string): Promise<number>;
  /** Reads attributes and state of the single matched element; never interacts with it. */
  describe(selector: string): Promise<ElementDescription | null>;
};

// Built with new Function so its source reaches the page verbatim (the dev/test TS loader would
// otherwise inject helpers such as __name that do not exist in the page).
const DESCRIBE_ELEMENT = new Function("el", `
  var attr = function (n) { return el.getAttribute(n); };
  var doc = el.ownerDocument;
  var labels = el.labels ? Array.prototype.map.call(el.labels, function (l) { return String(l.textContent || "").trim(); }) : [];
  var labelledBy = String(attr("aria-labelledby") || "").split(/\\s+/).filter(Boolean).map(function (id) {
    var n = doc.getElementById(id); return n ? String(n.textContent || "").trim() : "";
  });
  var label = labels.concat(labelledBy).filter(Boolean).join(" ") || null;
  var text = String(el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 160) || null;
  var testId = attr("data-testid"); if (testId == null) testId = attr("data-test-id"); if (testId == null) testId = attr("data-test");
  return {
    tag: String(el.tagName).toLowerCase(), type: attr("type"), role: attr("role"), testId: testId,
    name: attr("name"), id: el.id || null, ariaLabel: attr("aria-label"), label: label,
    placeholder: attr("placeholder"), title: attr("title"), value: el.tagName === "INPUT" ? attr("value") : null,
    text: text, hasHref: el.hasAttribute("href"), contentEditable: Boolean(el.isContentEditable)
  };
`) as (el: unknown) => unknown;

function toObservablePage(page: Page): ObservablePage {
  return {
    async locatorVisible(selector, timeoutMs) {
      try {
        await page.locator(selector).first().waitFor({ state: "visible", timeout: timeoutMs });
        return true;
      } catch {
        return false;
      }
    },
    async locatorCount(selector) {
      try {
        return await page.locator(selector).count();
      } catch {
        return 0;
      }
    },
    async describe(selector) {
      try {
        const loc = page.locator(selector);
        if ((await loc.count()) !== 1) return null;
        const [editable, enabled, visible] = await Promise.all([
          loc.isEditable().catch(() => false), // throws for element types that cannot be edited
          loc.isEnabled().catch(() => false),
          loc.isVisible().catch(() => false),
        ]);
        // Read-only: attribute and text reads only. No events are dispatched, nothing is focused.
        const attrs = (await loc.evaluate(DESCRIBE_ELEMENT)) as {
          tag: string; type: string | null; role: string | null; testId: string | null; name: string | null; id: string | null;
          ariaLabel: string | null; label: string | null; placeholder: string | null; title: string | null; value: string | null;
          text: string | null; hasHref: boolean; contentEditable: boolean;
        };
        const type = String(attrs.type ?? "").toLowerCase();
        const textControl = attrs.tag === "button" || attrs.tag === "a";
        const inputButton = attrs.tag === "input" && ["submit", "button", "reset"].includes(type);
        const accessibleName = attrs.ariaLabel || attrs.label || (textControl ? attrs.text : inputButton ? attrs.value : null) || attrs.placeholder || attrs.title || null;
        const { title: _title, value: _value, ...rest } = attrs;
        return { ...rest, accessibleName, editable, enabled, visible };
      } catch {
        return null;
      }
    },
  };
}

async function probeOneTarget(
  observable: ObservablePage,
  target: ProbeTarget,
  perCandidateTimeoutMs: number,
  deadline: number
): Promise<ProbeCandidateResult> {
  const attemptedSelectors: string[] = [];
  const rejected: Array<{ selector: string; reason: string }> = [];
  for (const selector of target.candidates) {
    if (Date.now() >= deadline) break;
    const remaining = deadline - Date.now();
    const timeout = Math.max(150, Math.min(perCandidateTimeoutMs, remaining));
    attemptedSelectors.push(selector);
    const visible = await observable.locatorVisible(selector, timeout);
    if (!visible) continue;
    const matchCount = await observable.locatorCount(selector);
    // Ambiguity is "unresolved", never "pick the first one".
    if (matchCount !== 1) { rejected.push({ selector, reason: `ambiguous: ${matchCount} matches` }); continue; }
    const element = await observable.describe(selector);
    if (!element) { rejected.push({ selector, reason: "element could not be described" }); continue; }
    const verdict = semanticMatch(target.kind, selector, element, target.identity);
    if ("reason" in verdict) { rejected.push({ selector, reason: verdict.reason }); continue; }
    return {
      key: target.key, selectedSelector: selector, matchCount, attemptedSelectors, element,
      semantic: { verified: true, identity: verdict.identity, role: verdict.role }, rejected,
    };
  }
  return { key: target.key, selectedSelector: null, matchCount: null, attemptedSelectors, rejected };
}

/**
 * Navigate once to pageUrl and, against that single loaded page, try each target's
 * candidate selectors in order until one resolves. One browser launch total, regardless
 * of how many targets are passed in. Never throws — any failure (SSRF-rejected
 * destination, auth redirect, navigation timeout, browser launch failure) resolves to
 * `{ ok: false }` so callers can fall through to the next repair tier unconditionally.
 */
export async function probeSelectorCandidates(
  pageUrl: string,
  targets: ProbeTarget[],
  options?: ProbeOptions
): Promise<ProbeOutcome> {
  const navigationTimeoutMs = options?.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  const perCandidateTimeoutMs = options?.perCandidateTimeoutMs ?? DEFAULT_PER_CANDIDATE_TIMEOUT_MS;
  const totalBudgetMs = options?.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;

  if (targets.length === 0) {
    return { ok: false, authGated: false, reason: "No probe targets provided" };
  }

  try {
    await validateUrl(pageUrl, {
      allowPrivateHosts: options?.allowPrivateHosts,
      allowHttp: options?.allowHttp,
    });
  } catch (err) {
    return {
      ok: false,
      authGated: false,
      reason: `Destination rejected: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (looksAuthGated(pageUrl)) {
    return { ok: false, authGated: true, reason: "Target URL path looks auth-gated" };
  }

  const startedAt = Date.now();
  const deadline = startedAt + totalBudgetMs;

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    });
    const page = await context.newPage();

    try {
      await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
    } catch (err) {
      return {
        ok: false,
        authGated: false,
        reason: `Navigation failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const finalUrl = page.url();
    if (looksAuthGated(finalUrl)) {
      return { ok: false, authGated: true, reason: "Post-navigation URL looks auth-gated" };
    }

    const observable = toObservablePage(page);
    // Every target gets a result entry, even ones skipped by the deadline (as "unresolved"),
    // so callers can rely on results.length === targets.length rather than checking for gaps.
    const results: ProbeCandidateResult[] = [];
    for (const target of targets) {
      if (Date.now() >= deadline) {
        results.push({ key: target.key, selectedSelector: null, matchCount: null, attemptedSelectors: [] });
        continue;
      }
      results.push(await probeOneTarget(observable, target, perCandidateTimeoutMs, deadline));
    }

    return { ok: true, authGated: false, finalUrl, results };
  } catch (err) {
    return {
      ok: false,
      authGated: false,
      reason: `Probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await browser?.close().catch(() => {});
  }
}
