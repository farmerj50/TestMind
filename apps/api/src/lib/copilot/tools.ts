// The complete, closed set of Copilot data tools. Every tool is READ-ONLY and goes through the
// authorization in data.ts. There is deliberately no SQL tool, no tool that triggers runs,
// edits specs, repairs code, approves gates, or publishes PRs - a model (or injected text in a
// log/spec/page) asking for one gets an "unknown tool" result, never a side effect.
import * as data from "./data.js";

type JsonSchema = Record<string, unknown>;
type ToolDef = { name: string; description: string; parameters: JsonSchema; run: (userId: string, args: any) => Promise<unknown> };

const jobId = { type: "string", description: "Operator / Autonomous QE job ID (cuid, starts with 'c')" };
const runId = { type: "string", description: "TestRun ID (cuid)" };
const jobOrRun = { type: "object", properties: { jobId, runId }, additionalProperties: false };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);

export const COPILOT_TOOLS: ToolDef[] = [
  {
    name: "resolve_record",
    description: "Resolve any TestMind ID the user mentions (job, Autonomous QE run, test run, or test result) to the record it names, within the user's authorized projects.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    run: (u, a) => data.resolveRecord(u, str(a?.id) ?? ""),
  },
  {
    name: "get_job_overview",
    description: "Status, stages with outcome reasons, linked test runs with pass/fail counts, coverage counts, approvals and page links for an Operator or Autonomous QE job.",
    parameters: { type: "object", properties: { jobId }, required: ["jobId"], additionalProperties: false },
    run: (u, a) => data.getJobOverview(u, str(a?.jobId) ?? ""),
  },
  {
    name: "get_generated_tests",
    description: "The Playwright spec files a job generated: file names, storage paths, test titles inside each spec, Suite editor links, scenario-to-test mapping, scenarios not generated, and scenario coverage status.",
    parameters: { type: "object", properties: { jobId }, required: ["jobId"], additionalProperties: false },
    run: (u, a) => data.getGeneratedTests(u, str(a?.jobId) ?? ""),
  },
  {
    name: "get_spec_source",
    description: "Read the (untrusted, redacted) source of one generated spec of a job, by artifactId or file name.",
    parameters: { type: "object", properties: { jobId, artifactId: { type: "string" }, file: { type: "string" } }, required: ["jobId"], additionalProperties: false },
    run: (u, a) => data.getSpecSource(u, str(a?.jobId) ?? "", { artifactId: str(a?.artifactId), file: str(a?.file) }),
  },
  {
    name: "get_run_results",
    description: "Individual test results (title, status, duration, failure message) for a job's test runs or a single test run. Optional status filter: passed | failed | skipped.",
    parameters: { type: "object", properties: { jobId, runId, status: { type: "string", enum: ["passed", "failed", "skipped"] } }, additionalProperties: false },
    run: (u, a) => data.getRunResults(u, { jobId: str(a?.jobId), runId: str(a?.runId), status: str(a?.status) }),
  },
  {
    name: "analyze_failures",
    description: "Failure analysis for a job or run: failures grouped by shared signature, classified as assertion / locator / timeout / auth / test_code vs infrastructure, with likely root cause, next steps, the pipeline's own investigations, and repair/self-heal history.",
    parameters: jobOrRun,
    run: (u, a) => data.analyzeFailures(u, { jobId: str(a?.jobId), runId: str(a?.runId) }),
  },
  {
    name: "get_artifacts",
    description: "Artifact references for a job or run (type, stage, storage location), plus redacted stdout/stderr log tails for each linked test run.",
    parameters: { type: "object", properties: { jobId, runId, includeLogs: { type: "boolean" } }, additionalProperties: false },
    run: (u, a) => data.getArtifacts(u, { jobId: str(a?.jobId), runId: str(a?.runId), includeLogs: a?.includeLogs !== false }),
  },
  {
    name: "compare_previous_runs",
    description: "Compare a job with the user's previous jobs of the same type in the project, or a test run with the previous completed run (newly failing / fixed / still failing tests).",
    parameters: jobOrRun,
    run: (u, a) => data.comparePreviousRuns(u, { jobId: str(a?.jobId), runId: str(a?.runId) }),
  },
  {
    name: "list_recent_jobs",
    description: "The user's most recent Operator / Autonomous QE jobs (optionally for one project), with status and links.",
    parameters: { type: "object", properties: { projectId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 25 } }, additionalProperties: false },
    run: (u, a) => data.listRecentJobs(u, { projectId: str(a?.projectId), limit: typeof a?.limit === "number" ? a.limit : undefined }),
  },
];

const BY_NAME = new Map(COPILOT_TOOLS.map((t) => [t.name, t]));
export const COPILOT_TOOL_NAMES = COPILOT_TOOLS.map((t) => t.name);

export function openAiToolSpecs() {
  return COPILOT_TOOLS.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

export async function executeCopilotTool(userId: string, name: string, rawArgs: unknown): Promise<unknown> {
  const tool = BY_NAME.get(name);
  if (!tool) return { ok: false, reason: "unknown_tool", message: `Copilot has no tool named "${String(name).slice(0, 60)}". Copilot is read-only: it cannot run tests, edit specs, repair code, approve gates or publish PRs.` };
  let args: unknown = rawArgs;
  if (typeof rawArgs === "string") {
    try { args = rawArgs.trim() ? JSON.parse(rawArgs) : {}; } catch { return { ok: false, reason: "bad_arguments", message: "Tool arguments were not valid JSON." }; }
  }
  try {
    return await tool.run(userId, args ?? {});
  } catch (err: any) {
    return { ok: false, reason: "tool_error", message: `The ${name} lookup failed: ${String(err?.message ?? err).slice(0, 200)}` };
  }
}
