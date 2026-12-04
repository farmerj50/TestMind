// A repair is applied to disk before its verification rerun (the rerun needs the patched file).
// When verification fails, the patch must not stay behind: restore the original spec - but only
// where the file still holds exactly the failed patch, so a later human or tool edit is never
// clobbered. Every rollback is recorded on the attempt for audit.
import fs from "node:fs/promises";
import { prisma } from "../prisma.js";

export type RollbackDecision = "restore" | "already_original" | "modified_since" | "missing";

/** Pure decision for one file. */
export function decideRollback(current: string | null, original: string, repaired: string): RollbackDecision {
  if (current === null) return "missing";
  if (current === repaired) return "restore";
  if (current === original) return "already_original";
  return "modified_since";
}

export async function rollbackFailedRepairs(attemptIds: string[], deps: { mirrors?: (projectId: string, target: string) => Promise<string[]> } = {}) {
  if (!attemptIds.length) return [];
  const attempts = await prisma.testHealingAttempt.findMany({
    where: { id: { in: attemptIds }, status: "failed" },
    select: { id: true, targetSpec: true, originalSpec: true, repairedSpec: true, response: true, run: { select: { projectId: true } } },
  });
  const mirrors = deps.mirrors ?? (async (projectId: string, target: string) => (await import("../ai/core/repair-service.js")).curatedMirrorPaths(projectId, target));
  const report: Array<{ attemptId: string; files: Array<{ file: string; decision: RollbackDecision }> }> = [];
  for (const a of attempts) {
    // Staged repairs have their own compare-and-restore journal; legacy reruns must not touch them.
    if ((a.response as any)?.staged || (a.response as any)?.rerunQueued === false) continue;
    if (!a.targetSpec || a.originalSpec == null || a.repairedSpec == null || a.originalSpec === a.repairedSpec) continue;
    const files: Array<{ file: string; decision: RollbackDecision }> = [];
    for (const file of [...new Set([a.targetSpec, ...(await mirrors(a.run.projectId, a.targetSpec).catch(() => []))])]) {
      const current = await fs.readFile(file, "utf8").catch(() => null);
      const decision = decideRollback(current, a.originalSpec, a.repairedSpec);
      if (decision === "restore") await fs.writeFile(file, a.originalSpec, "utf8");
      files.push({ file, decision });
    }
    await prisma.testHealingAttempt.update({
      where: { id: a.id },
      data: { response: { ...((a.response ?? {}) as Record<string, unknown>), rollback: { at: new Date().toISOString(), reason: "verification failed - original spec restored where the patch was still in place", files } } },
    });
    report.push({ attemptId: a.id, files });
  }
  return report;
}
