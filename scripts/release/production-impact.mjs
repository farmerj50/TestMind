// READ-ONLY release impact assessment for the RC-2026-12-01 test-target policy.
//
//   TARGET_DATABASE_URL="<production DATABASE_PUBLIC_URL>" node --import tsx scripts/release/production-impact.mjs
//
// Classifies every application URL a suite execution or autonomous QE run could target (environment
// base URLs, shared-steps base URL, non-git project URL) with the SAME policy the release enforces
// (apps/api/src/lib/outbound-policy.ts), evaluated as production: NODE_ENV=production, no development
// fixtures. Nothing is written to the database: the session is read-only and only SELECTs are issued.
// Console output is aggregate; per-project detail goes to testmind-reports/release (gitignored).
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(path.join(repo, "apps/api/package.json"));
const { PrismaClient } = require("@prisma/client");
const url = process.env.TARGET_DATABASE_URL;
if (!url) { console.error("TARGET_DATABASE_URL is required (it is never printed)."); process.exit(2); }

// Evaluate exactly as production will: dev fixtures are ignored in production.
process.env.NODE_ENV = "production";
delete process.env.TM_OUTBOUND_DEV_FIXTURES;
const optIn = process.argv.includes("--assume-private-optin");
if (optIn) process.env.TM_ALLOW_PRIVATE_OUTBOUND = "1"; else delete process.env.TM_ALLOW_PRIVATE_OUTBOUND;
const { checkTestTarget } = await import(pathToFileURL(path.join(repo, "apps/api/src/lib/outbound-policy.ts")).href);
const { isLikelyGitRepoUrl } = await import(pathToFileURL(path.join(repo, "apps/api/src/lib/git-url.ts")).href);

const prisma = new PrismaClient({ datasourceUrl: url });
const ro = async (fn) => prisma.$transaction(async (tx) => { await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY"); return fn(tx); }, { timeout: 120_000 });
const [projects, envs, recent] = await ro(async (tx) => Promise.all([
  tx.project.findMany({ select: { id: true, repoUrl: true, sharedSteps: true } }),
  tx.environment.findMany({ select: { id: true, projectId: true, baseUrl: true } }),
  tx.testRun.groupBy({ by: ["projectId"], where: { createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }, _count: { _all: true } }),
]));
await prisma.$disconnect();

const runs30 = new Map(recent.map((r) => [r.projectId, r._count._all]));
const category = (reason) => /https/.test(reason) ? "http (https required)"
  : /loopback|local name/.test(reason) ? "loopback/localhost"
  : /link-local/.test(reason) ? "link-local/metadata"
  : /private/.test(reason) ? "private network"
  : /could not be resolved|did not resolve/.test(reason) ? "unresolvable from this machine (re-checked by the worker)"
  : /Credentials/.test(reason) ? "credentials embedded in URL" : "other";
const findings = [];
const consider = async (projectId, source, raw) => {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw.trim())) return;
  try { await checkTestTarget(raw.trim()); }
  catch (e) { findings.push({ projectId, source, host: (() => { try { return new URL(raw).host; } catch { return "?"; } })(), category: category(String(e.message)), reason: String(e.message).slice(0, 160), runsLast30Days: runs30.get(projectId) ?? 0 }); }
};
for (const p of projects) {
  const repoUrl = (p.repoUrl ?? "").trim();
  if (repoUrl && !isLikelyGitRepoUrl(repoUrl)) await consider(p.id, "project app URL", repoUrl);
  await consider(p.id, "shared-steps baseUrl", p.sharedSteps?.baseUrl);
}
for (const e of envs) await consider(e.projectId, `environment ${e.id}`, e.baseUrl);

const affected = [...new Set(findings.map((f) => f.projectId))];
const byCategory = findings.reduce((m, f) => ((m[f.category] = (m[f.category] ?? 0) + 1), m), {});
const activeAffected = affected.filter((id) => (runs30.get(id) ?? 0) > 0);
const outDir = path.join(repo, "testmind-reports", "release");
fs.mkdirSync(outDir, { recursive: true });
const detail = path.join(outDir, `production-impact-${new Date().toISOString().replace(/[:.]/g, "-")}${optIn ? "-optin" : ""}.json`);
fs.writeFileSync(detail, JSON.stringify({ assumedPrivateOptIn: optIn, projects: projects.length, environments: envs.length, affectedProjects: affected.length, findings }, null, 2));
console.log(JSON.stringify({ readOnly: true, assumedPrivateOptIn: optIn, projectsScanned: projects.length, environmentsScanned: envs.length, targetsRejected: findings.length, projectsAffected: affected.length, projectsAffectedWithRunsLast30Days: activeAffected.length, byCategory, detail }, null, 2));
