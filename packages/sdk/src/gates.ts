// Quality gates: "passRate>=95,failed<=0,total>=1". Evaluated on the execution's results.
import type { ExecutionResults } from "./types.js";

export const METRICS = ["total", "passed", "failed", "errors", "skipped", "passRate"] as const;
export type Metric = (typeof METRICS)[number];
export type Op = ">=" | "<=" | ">" | "<" | "==" | "!=";
export type Gate = { metric: Metric; op: Op; value: number; expr: string };
export type GateCheck = Gate & { actual: number; passed: boolean };
export type GateReport = { passed: boolean; metrics: Record<Metric, number>; checks: GateCheck[] };

/** Default when no --gate is given: at least one test ran and none failed or errored. */
export const DEFAULT_GATES = "total>=1,failed<=0,errors<=0";

export function parseGates(spec: string): Gate[] {
  const gates: Gate[] = [];
  for (const raw of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^([A-Za-z]+)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?)$/.exec(raw);
    if (!m || !(METRICS as readonly string[]).includes(m[1])) throw new Error(`Invalid gate "${raw}". Use <metric><op><number> with metric in ${METRICS.join(", ")}`);
    gates.push({ metric: m[1] as Metric, op: m[2] as Op, value: Number(m[3]), expr: raw });
  }
  if (!gates.length) throw new Error("At least one gate is required");
  return gates;
}

export function metricsOf(results: Pick<ExecutionResults, "results">): Record<Metric, number> {
  const r = results.results;
  const count = (s: string) => r.filter((x) => x.status === s).length;
  const passed = count("passed"), failed = count("failed"), errors = count("error"), skipped = count("skipped");
  const executed = passed + failed + errors;
  return { total: r.length, passed, failed, errors, skipped, passRate: executed ? Math.round((passed / executed) * 10_000) / 100 : 0 };
}

const cmp: Record<Op, (a: number, b: number) => boolean> = { ">=": (a, b) => a >= b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, "<": (a, b) => a < b, "==": (a, b) => a === b, "!=": (a, b) => a !== b };

export function evaluateGates(results: Pick<ExecutionResults, "results">, gates: Gate[]): GateReport {
  const metrics = metricsOf(results);
  const checks = gates.map((g) => ({ ...g, actual: metrics[g.metric], passed: cmp[g.op](metrics[g.metric], g.value) }));
  return { passed: checks.every((c) => c.passed), metrics, checks };
}
