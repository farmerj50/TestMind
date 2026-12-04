// Pure intent handling for Copilot: pulls record IDs out of natural language, decides which
// read-only data tools a question needs, and carries the resolved record forward so follow-up
// questions ("why did it fail?", "show me the spec") stay bound to the same job/run.

export type CopilotIntent =
  | "overview"
  | "generated_tests"
  | "coverage"
  | "failures"
  | "results"
  | "logs"
  | "artifacts"
  | "compare"
  | "spec_source"
  | "recent";

export type CopilotFocus = { kind: "operator_job" | "test_run"; id: string; projectId?: string | null };

// Prisma cuid() ids: 'c' + 24 lowercase alphanumerics.
const CUID = /\bc[a-z0-9]{24}\b/g;

export function extractRecordIds(text: string): string[] {
  return [...new Set(String(text ?? "").match(CUID) ?? [])];
}

const INTENT_RULES: Array<{ intent: CopilotIntent; test: RegExp }> = [
  { intent: "generated_tests", test: /\b(?:where (?:are|is|did)|which|what|list|show|find)\b[^?]*\b(?:tests?|specs?|files?|suites?)\b|\bgenerated\b|\bcreated\b[^?]*\b(?:tests?|specs?)|\bspec (?:names?|files?|paths?|locations?)\b|\bsuite (?:paths?|locations?)\b|\bsaved\b/i },
  { intent: "coverage", test: /\bcoverage\b|\bscenarios?\b|\bmanifest\b|\bunimplemented\b|\bblocked\b|\bplan(?:ned)?\b/i },
  { intent: "failures", test: /\bfail(?:ed|ing|ures?|s)?\b|\bbroke(?:n)?\b|\berrors?\b|\bwhy\b|\broot cause\b|\bwhat went wrong\b|\bflak(?:y|iness)\b|\bstack ?traces?\b|\brepair(?:ed|s)?\b|\bheal(?:ed|ing)?\b|\bdebug\b|\bfix\b/i },
  { intent: "results", test: /\bresults?\b|\bpass(?:ed|ing)?\b|\bstatus\b|\bhow (?:did|many)\b|\boutcome\b/i },
  { intent: "logs", test: /\blogs?\b|\bstdout\b|\bstderr\b|\bconsole\b|\boutput\b/i },
  { intent: "artifacts", test: /\bartifacts?\b|\btraces?\b|\bscreenshots?\b|\bvideos?\b|\breports?\b|\bevidence\b|\bwhere (?:are|is) (?:the )?(?:files|artifacts|evidence)\b|\bstored\b|\breside\b/i },
  { intent: "compare", test: /\bcompare\b|\bprevious\b|\blast (?:run|time|job)\b|\bbefore\b|\bregress(?:ion|ed)?\b|\bdiff(?:erence)?\b|\bchanged?\b|\bhistory\b|\btrend\b/i },
  { intent: "spec_source", test: /\bsource\b|\bcode\b|\bshow (?:me )?the spec\b|\bopen the spec\b|\bcontents?\b|\bwhat does (?:the|this) (?:test|spec)\b/i },
  { intent: "recent", test: /\b(?:latest|most recent|last|recent)\b[^?]*\b(?:job|run|qe|autonomous)\b|\bmy (?:jobs|runs)\b/i },
];

export function detectIntents(text: string): CopilotIntent[] {
  const found = INTENT_RULES.filter((r) => r.test.test(String(text ?? ""))).map((r) => r.intent);
  return [...new Set(found)];
}

/** Questions that refer back to an already-resolved record ("it", "this job", "that run"). */
export function isFollowUp(text: string): boolean {
  return /\b(?:it|its|this|that|these|those|the (?:job|run|tests?|specs?|failures?))\b/i.test(String(text ?? "")) || detectIntents(text).length > 0;
}

/**
 * Picks the record the current question is about: an ID in the latest user message wins;
 * otherwise the focus carried from the previous turn; otherwise the most recent ID mentioned
 * anywhere in the conversation (user messages only - assistant text is not trusted for IDs).
 */
export function selectTargetId(
  messages: Array<{ role: string; content: string }>,
  focus?: CopilotFocus | null,
): { id: string | null; source: "message" | "focus" | "history" | null } {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const inLatest = extractRecordIds(lastUser?.content ?? "");
  if (inLatest.length) return { id: inLatest[inLatest.length - 1], source: "message" };
  if (focus?.id && /^c[a-z0-9]{24}$/.test(focus.id)) return { id: focus.id, source: "focus" };
  for (const m of [...messages].reverse()) {
    if (m.role !== "user") continue;
    const ids = extractRecordIds(m.content);
    if (ids.length) return { id: ids[ids.length - 1], source: "history" };
  }
  return { id: null, source: null };
}

/** Which read-only tools to pre-fetch for a resolved record, before the model reasons. */
export function toolsForIntents(kind: CopilotFocus["kind"], intents: CopilotIntent[]): string[] {
  const tools = new Set<string>();
  if (kind === "operator_job") tools.add("get_job_overview");
  if (kind === "test_run") tools.add("get_run_results");
  for (const intent of intents) {
    if (intent === "generated_tests" && kind === "operator_job") tools.add("get_generated_tests");
    if (intent === "coverage" && kind === "operator_job") { tools.add("get_generated_tests"); }
    if (intent === "failures") tools.add("analyze_failures");
    if (intent === "results") tools.add("get_run_results");
    if (intent === "logs" || intent === "artifacts") tools.add("get_artifacts");
    if (intent === "compare") tools.add("compare_previous_runs");
  }
  // A bare "tell me about <id>" still gets the most useful evidence for a job.
  if (kind === "operator_job" && intents.length === 0) { tools.add("get_generated_tests"); tools.add("analyze_failures"); }
  return [...tools];
}
