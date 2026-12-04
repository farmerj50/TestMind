// Removes repository-derived knowledge that was never verified for a project (see
// lib/repository-cleanup.ts). DRY RUN by default: writes a complete backup of the application
// model and a cleanup report, and changes nothing.
//
//   pnpm --filter api exec tsx src/scripts/cleanup-unverified-repository-data.ts --project <id>
//   ... --project <id> --apply --expect-sha <model sha256> --expect-plan <plan digest>
//
// --apply requires BOTH values from the reviewed dry-run report: the model SHA-256 and the plan
// digest (pages removed + test cases archived). If either changed since the review, nothing is
// applied - run the dry run again and re-review. Test cases are only ARCHIVED (status), never
// deleted, so their execution history is preserved.
import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "../prisma.js";
import { REPORT_ROOT } from "../lib/storageRoots.js";
import { normalizeApplicationModel } from "../lib/application-model.js";
import { loadPlanInputs } from "../lib/app-knowledge-store.js";
import { applyCleanupPlan, modelSha256, planUnverifiedRepositoryCleanup, type CleanupPlan } from "../lib/repository-cleanup.js";

function arg(name: string) { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; }
const projectId = arg("--project");
const apply = process.argv.includes("--apply");
const expectSha = arg("--expect-sha");
const expectPlan = arg("--expect-plan");
if (!projectId) { console.error("--project <id> is required"); process.exit(2); }

const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true, applicationModel: true, applicationModelVersion: true } });
if (!project) { console.error(`Project ${projectId} not found`); process.exit(2); }
const sha = modelSha256(project.applicationModel);
const inputs = await loadPlanInputs(projectId);
const testCases = await prisma.testCase.findMany({ where: { projectId }, select: { id: true, title: true, status: true } });
const ctx = { existingTestTitles: inputs.existingTests.map((t) => t.title), coverageRoutes: inputs.coverageRoutes, testCases };
const store = normalizeApplicationModel(project.applicationModel);
const plan = planUnverifiedRepositoryCleanup(store, projectId, ctx);

const removed = new Set(plan.removePages.map((p) => p.route));
const archived = new Set(plan.archiveTestCases.map((t) => t.id));
// Other tests naming a removed route are reported for human review, never modified.
const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phantomTests = removed.size
  ? testCases.filter((t) => !archived.has(t.id) && [...removed].some((r) => new RegExp(`(^|[\\s(])${escapeRe(r)}(?=$|[\\s)/])`).test(t.title)))
  : [];
const resultCount = archived.size ? await prisma.testResult.count({ where: { testCaseId: { in: [...archived] } } }) : 0;

if (!apply) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(REPORT_ROOT, "backups");
  await fs.mkdir(dir, { recursive: true });
  const base = path.join(dir, `${projectId}-application-model-v${project.applicationModelVersion}-${stamp}`);
  await fs.writeFile(`${base}.backup.json`, JSON.stringify({ projectId, projectName: project.name, applicationModelVersion: project.applicationModelVersion, sha256: sha, capturedAt: new Date().toISOString(), applicationModel: project.applicationModel }, null, 2));
  const report = { mode: "dry-run", projectId, projectName: project.name, applicationModelVersion: project.applicationModelVersion, sha256: sha, planDigest: plan.planDigest, plan, archivedTestResultsPreserved: resultCount, relatedTestCases: { count: phantomTests.length, note: "Not modified by this cleanup. Other tests that name a removed route; review separately.", sample: phantomTests.slice(0, 40).map((t) => t.title) } };
  await fs.writeFile(`${base}.cleanup-report.json`, JSON.stringify(report, null, 2));
  await fs.writeFile(`${base}.cleanup-report.md`, markdown(report.projectName, project.applicationModelVersion, sha, plan, resultCount, phantomTests.length, phantomTests.slice(0, 40).map((t) => t.title)));
  console.log(JSON.stringify({ mode: "dry-run", backup: `${base}.backup.json`, report: `${base}.cleanup-report.md`, sha256: sha, planDigest: plan.planDigest, declaredRemoved: plan.declared, pagesRemoved: plan.removePages.length, pagesKept: plan.keepOverlappingPages.length, testCasesArchived: plan.archiveTestCases.length, archivedTestResultsPreserved: resultCount, relatedTestCases: phantomTests.length }, null, 2));
} else {
  if (expectSha !== sha) { console.error(`Refusing to apply: model SHA-256 is ${sha}, expected ${expectSha}. Re-run the dry run and review the new report.`); process.exit(3); }
  if (expectPlan !== plan.planDigest) { console.error(`Refusing to apply: plan digest is ${plan.planDigest}, expected ${expectPlan}. Re-run the dry run and review the new report.`); process.exit(3); }
  const { applyApplicationModelMerge } = await import("../lib/application-model-store.js");
  await applyApplicationModelMerge(projectId, (current) => {
    if (modelSha256(current) !== sha && modelSha256(normalizeApplicationModel(current)) !== modelSha256(normalizeApplicationModel(project.applicationModel))) throw new Error("Application model changed during apply - nothing written");
    const fresh = planUnverifiedRepositoryCleanup(current, projectId, ctx);
    if (fresh.planDigest !== plan.planDigest) throw new Error("Cleanup plan changed - nothing written");
    return applyCleanupPlan(current, fresh);
  });
  // Archive (status only) the exact reviewed test cases; results/history rows are not touched.
  const ids = plan.archiveTestCases.map((t) => t.id);
  const archivedNow = ids.length ? (await prisma.testCase.updateMany({ where: { id: { in: ids }, projectId, status: { not: "archived" } }, data: { status: "archived" } })).count : 0;
  console.log(JSON.stringify({ mode: "applied", projectId, declaredRemoved: !!plan.declared, pagesRemoved: plan.removePages.map((p) => p.route), testCasesArchived: archivedNow }, null, 2));
}
await prisma.$disconnect();

function markdown(name: string, version: number, sha: string, plan: CleanupPlan, preservedResults: number, testCount: number, tests: string[]) {
  const lines = [
    `# Cleanup dry run - ${name} (${plan.projectId})`, "",
    `Application model version ${version}, SHA-256 \`${sha}\`. Plan digest \`${plan.planDigest}\`. Nothing has been changed.`, "",
    `Apply only after review: \`--apply --expect-sha ${sha} --expect-plan ${plan.planDigest}\``, "",
    "## Proposed removals", "",
    plan.declared ? `- **declared** block from repository \`${plan.declared.repo}\` (inspected ${plan.declared.inspectedAt}): ${plan.declared.uiRoutes} UI routes, ${plan.declared.apiRoutes} API routes, ${plan.declared.testFiles} test files - ${plan.declared.reason}.` : "- declared: nothing to remove (absent or verified for this project).",
    `- **pages**: ${plan.removePages.length}`,
    ...plan.removePages.map((p) => `  - \`${p.route}\` - ${p.access} (run ${p.observedBy ?? "?"}): ${p.reason}`), "",
    `- **test cases archived** (status only; ${preservedResults} execution result(s) preserved): ${plan.archiveTestCases.length}`,
    ...plan.archiveTestCases.map((t) => `  - \`${t.id}\` ${t.title} - routes ${t.routes.join(", ")}`), "",
    "## Kept (backed by evidence)", "",
    ...plan.keepOverlappingPages.map((p) => `- \`${p.route}\` - ${p.reason}`), "",
    "## Section sizes after cleanup", "",
    ...Object.entries(plan.untouchedSections).map(([k, v]) => `- ${k}: ${v}`), "",
    `## Other tests naming a removed route (not modified - review separately): ${testCount}`, "",
    ...tests.map((t) => `- ${t}`),
  ];
  return lines.join("\n") + "\n";
}
