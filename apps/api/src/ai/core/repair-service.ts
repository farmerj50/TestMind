import fs from "fs/promises";
import path from "path";
import { prisma } from "../../prisma.js";
import { CURATED_ROOT, GENERATED_ROOT } from "../../lib/storageRoots.js";
import type { HealFixType } from "./repair-policy.js";

const toJson = <T>(value: T): any => JSON.parse(JSON.stringify(value));

// Only mirror into registered suites owned by this project. A matching filename
// in another project's directory is not evidence that it is the same test.
/** Existing curated-suite copies (owned by this project) of a generated spec. */
export async function curatedMirrorPaths(projectId: string, repoAbsolutePath: string): Promise<string[]> {
  const inside = (root: string, file: string) => { const rel = path.relative(root, file); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  const generatedRoot = path.resolve(GENERATED_ROOT);
  const repoAbs = path.resolve(repoAbsolutePath);
  if (!inside(generatedRoot, repoAbs)) return [];
  const parts = path.relative(generatedRoot, repoAbs).split(path.sep);
  if (parts.length < 3 || parts[1] !== projectId) return [];
  const specRel = parts.slice(2).join(path.sep);
  const suites = await prisma.curatedSuite.findMany({ where: { projectId }, select: { rootRel: true } });
  const root = await fs.realpath(CURATED_ROOT).catch(() => null);
  if (!root) return [];
  const out: string[] = [];
  for (const suite of suites) {
    try {
      const suiteRoot = await fs.realpath(path.resolve(root, suite.rootRel));
      const candidate = await fs.realpath(path.resolve(suiteRoot, specRel));
      if (!inside(root, suiteRoot) || !inside(suiteRoot, candidate)) continue;
      out.push(candidate);
    } catch { /* No existing owned copy; do not create one. */ }
  }
  return out;
}

// Compatibility entry points fail closed. Publication belongs exclusively to staged verification.
export async function recordRuleRepairSuccess(_input: unknown): Promise<never> {
  throw new Error('Repair publication requires successful staged verification');
}
export async function recordLlmRepairSuccess(_input: unknown): Promise<never> {
  throw new Error('Repair publication requires successful staged verification');
}

export async function recordRepairFailure(input: {
  attemptId: string;
  message: string;
}) {
  const { attemptId, message } = input;
  const existing = await prisma.testHealingAttempt.findUnique({ where: { id: attemptId }, select: { response: true } });
  const rejectedByPolicy =
    /validation failed|forbidden|payload too large|introduced new import|dynamic import|new Function|eval|patch operations/i.test(
      message
    );
  await prisma.testHealingAttempt.update({
    where: { id: attemptId },
    data: {
      status: "failed",
      error: message,
      response: {
        ...((existing?.response as Record<string, unknown>) ?? {}),
        fixType: (rejectedByPolicy ? "llm_rejected_policy" : "none") as HealFixType,
        fixDetails: toJson({
          reason: message,
          rejectedByPolicy,
        }),
      },
    },
  });
}

export function shouldQueueTargetedRerun(totalFailed: number) {
  return totalFailed <= 1;
}

export async function shouldQueueFinalSuiteRerun(runId: string) {
  const remaining = await prisma.testHealingAttempt.count({
    where: { runId, status: { not: "succeeded" } },
  });
  return remaining === 0;
}
