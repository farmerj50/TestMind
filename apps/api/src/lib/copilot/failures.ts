// Pure failure classification + grouping for Copilot failure analysis. Distinguishes assertion
// failures (the app did not behave as the test expects) from infrastructure / environment errors
// (the test never got a fair chance), and groups results that share one underlying signature.

export type FailureCategory =
  | "assertion"
  | "locator"
  | "timeout"
  | "navigation"
  | "auth"
  | "test_code"
  | "infrastructure"
  | "unknown";

export const INFRASTRUCTURE_CATEGORIES: FailureCategory[] = ["infrastructure", "navigation"];

type Rule = { category: FailureCategory; test: RegExp };

// Order matters: first match wins. Infrastructure signals are checked before assertion signals
// because a crashed browser or refused connection often surfaces inside an expect() call.
const RULES: Rule[] = [
  { category: "infrastructure", test: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|EADDRINUSE|socket hang up|net::ERR_(?:CONNECTION_REFUSED|NAME_NOT_RESOLVED|CONNECTION_RESET|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|CONNECTION_TIMED_OUT|TUNNEL_CONNECTION_FAILED|CERT_)|browserType\.launch|Executable doesn't exist|Target (?:page, context or browser|closed)|has been closed|Browser closed|out of memory|ENOMEM|ENOSPC|worker process exited|spawn \S+ ENOENT|\b50[234]\b (?:Bad Gateway|Service Unavailable|Gateway Timeout)|Bad Gateway|Service Unavailable|Gateway Timeout/i },
  { category: "test_code", test: /SyntaxError|ReferenceError|Cannot find module|is not a function|is not defined|TypeError: Cannot read propert|Unexpected token|Error: No tests found|TS\d{4}:/i },
  { category: "auth", test: /\b401\b|\b403\b|Unauthorized|Forbidden|not authenticated|login (?:failed|required)|session expired|invalid credentials/i },
  { category: "assertion", test: /\bexpect\(|AssertionError|toHave[A-Z]\w*|toBe[A-Z]\w*|toEqual|toContain|toMatch|Expected[:\s]|Received[:\s]/ },
  { category: "locator", test: /strict mode violation|resolved to \d+ elements?|waiting for (?:locator|selector|getBy)|element is not (?:visible|attached|enabled|stable)|locator\.(?:click|fill|check|hover|press|selectOption)|No node found|Element is outside of the viewport/i },
  { category: "navigation", test: /page\.goto|net::ERR_|navigation (?:failed|timeout)|frame was detached|ERR_ABORTED/i },
  { category: "timeout", test: /Timeout \d+ms exceeded|Test timeout of \d+ms|timed out|exceeded while/i },
];

export function classifyFailure(message: string | null | undefined, status?: string | null): FailureCategory {
  const text = String(message ?? "");
  if (!text.trim()) return status === "timedOut" ? "timeout" : "unknown";
  for (const rule of RULES) if (rule.test.test(text)) return rule.category;
  return status === "timedOut" ? "timeout" : "unknown";
}

export function isInfrastructure(category: FailureCategory): boolean {
  return INFRASTRUCTURE_CATEGORIES.includes(category);
}

/** A stable signature so the same root cause across tests/runs groups together. */
export function failureSignature(message: string | null | undefined): string {
  const firstLines = String(message ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "") // ANSI colour codes
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^at\s/.test(l) && !/^\d+\s*\|/.test(l)) // drop stack frames and code frames
    .slice(0, 2)
    .join(" ");
  return firstLines
    .replace(/https?:\/\/[^\s'"]+/g, (u) => { try { return new URL(u).origin; } catch { return "<url>"; } })
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "<id>")
    .replace(/\bc[a-z0-9]{24}\b/g, "<id>")
    .replace(/\d+(?:\.\d+)?/g, "N")
    .replace(/\s+/g, " ")
    .slice(0, 160)
    .trim() || "(no message)";
}

const ROOT_CAUSE: Record<FailureCategory, { cause: string; next: string }> = {
  assertion: { cause: "The application responded, but its content/state did not match what the test asserts. Either the product regressed or the test's expectation is out of date.", next: "Open the failing test's trace/screenshot, compare the expected vs received values, and decide whether this is a product defect (file a bug) or a stale expectation (update the assertion)." },
  locator: { cause: "The test could not find or interact with an element - the selector no longer matches the page (UI change or brittle locator).", next: "Check the screenshot/DOM at failure time and update the locator to a role/label/test-id based one; self-heal repair is usually appropriate here." },
  timeout: { cause: "An action or wait exceeded its time budget - slow page, missing element, or a wait on a condition that never became true.", next: "Look at the trace for the step that hung; if the page is merely slow, raise the specific timeout, otherwise treat as a locator or assertion problem." },
  navigation: { cause: "Page navigation failed or was aborted, so the test never reached the state under test.", next: "Verify the target URL/route exists in the environment under test and that the base URL is correct and reachable." },
  auth: { cause: "Requests were rejected as unauthenticated/unauthorized - login did not succeed or the session expired.", next: "Check the run's credentials/auth session and the login path; re-run after re-authenticating." },
  test_code: { cause: "The spec itself failed to compile or threw a programming error before/while running - a test-code defect, not an application failure.", next: "Open the generated spec and fix the syntax/import/runtime error; these are not product bugs." },
  infrastructure: { cause: "The environment failed (connection refused, DNS, browser crash, resource exhaustion, 5xx gateway) - the test never got a fair chance to verify the application.", next: "Confirm the target environment is up and reachable from the runner, then re-run. Do not repair tests for these failures." },
  unknown: { cause: "The recorded failure message does not identify a clear cause.", next: "Open the run's logs and trace for this test to see the first error." },
};

export type FailureInput = { resultId: string; runId: string; title: string; status: string; message: string | null; testCaseId?: string | null };
export type FailureGroup = {
  category: FailureCategory;
  infrastructure: boolean;
  signature: string;
  count: number;
  tests: Array<{ title: string; runId: string; resultId: string; status: string; testCaseId: string | null }>;
  exampleMessage: string;
  likelyRootCause: string;
  recommendedNextStep: string;
};

export const FAILED_STATUSES = ["failed", "error", "timedOut", "interrupted"];

export function groupFailures(results: FailureInput[]): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const r of results) {
    if (!FAILED_STATUSES.includes(r.status)) continue;
    const category = classifyFailure(r.message, r.status);
    const signature = failureSignature(r.message);
    const key = `${category}::${signature}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        category,
        infrastructure: isInfrastructure(category),
        signature,
        count: 0,
        tests: [],
        exampleMessage: String(r.message ?? "").slice(0, 1200),
        likelyRootCause: ROOT_CAUSE[category].cause,
        recommendedNextStep: ROOT_CAUSE[category].next,
      };
      groups.set(key, g);
    }
    g.count++;
    if (g.tests.length < 25) g.tests.push({ title: r.title, runId: r.runId, resultId: r.resultId, status: r.status, testCaseId: r.testCaseId ?? null });
  }
  // Infrastructure first (it invalidates other results), then by size.
  return [...groups.values()].sort((a, b) => Number(b.infrastructure) - Number(a.infrastructure) || b.count - a.count);
}
