// The single resource resolver for machine (/v1) access. Every ID a client sends - direct or
// indirect (operator job, QE run, test run, test result, artifact) - is resolved to its OWNING
// project and checked: project.orgId === principal.orgId, the principal holds a grant on that
// project with the needed permission. Missing and forbidden resources are indistinguishable
// (null -> 404 not_found). User-owned projects (orgId null) are never machine-reachable.
import { prisma } from "../../prisma.js";
import { grantAllows, type ProjectPermission, type ServicePrincipalCtx } from "./principal.js";

export type ScopedProject = { id: string; name: string; orgId: string; ownerId: string; baseUrl: string | null };

export async function authorizeProject(p: ServicePrincipalCtx, projectId: string, need: ProjectPermission): Promise<ScopedProject | null> {
  if (typeof projectId !== "string" || !/^[a-z0-9]{10,40}$/i.test(projectId)) return null;
  const [project, grant] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { id: true, name: true, orgId: true, ownerId: true, repoUrl: true } }),
    prisma.servicePrincipalProject.findUnique({ where: { principalId_projectId: { principalId: p.principalId, projectId } }, select: { permissions: true } }),
  ]);
  if (!project || !project.orgId || project.orgId !== p.orgId) return null;
  if (!grant || !grantAllows(grant.permissions, need)) return null;
  return { id: project.id, name: project.name, orgId: project.orgId, ownerId: project.ownerId, baseUrl: /^https?:\/\//i.test(project.repoUrl) && !/github\.com|gitlab\.com|bitbucket\.org/i.test(project.repoUrl) ? project.repoUrl : null };
}

export async function grantedProjectIds(p: ServicePrincipalCtx, need: ProjectPermission): Promise<string[]> {
  const grants = await prisma.servicePrincipalProject.findMany({ where: { principalId: p.principalId }, select: { projectId: true, permissions: true } });
  const ids = grants.filter((g) => grantAllows(g.permissions, need)).map((g) => g.projectId);
  if (!ids.length) return [];
  // Re-check org attachment at read time: detaching a project from the org revokes access.
  return (await prisma.project.findMany({ where: { id: { in: ids }, orgId: p.orgId }, select: { id: true } })).map((x) => x.id);
}

export async function resolveOperatorJob(p: ServicePrincipalCtx, jobId: string, need: ProjectPermission) {
  if (typeof jobId !== "string" || jobId.length > 64) return null;
  const job = await prisma.operatorJob.findUnique({ where: { id: jobId } });
  if (!job) return null;
  const project = await authorizeProject(p, job.projectId, need);
  return project ? { job, project } : null;
}

export async function resolveTestRun(p: ServicePrincipalCtx, runId: string, need: ProjectPermission) {
  if (typeof runId !== "string" || runId.length > 64) return null;
  const run = await prisma.testRun.findUnique({ where: { id: runId }, select: { id: true, projectId: true, status: true, summary: true, error: true, createdAt: true, startedAt: true, finishedAt: true, artifactsJson: true, rerunOfId: true } });
  if (!run) return null;
  const project = await authorizeProject(p, run.projectId, need);
  return project ? { run, project } : null;
}

/** Test runs that belong to an operator job (its tasks/artifacts) - always within the job's project. */
export async function runIdsOfJob(jobId: string, projectId: string): Promise<string[]> {
  const [tasks, artifacts] = await Promise.all([
    prisma.operatorTask.findMany({ where: { jobId }, select: { testRunId: true } }),
    prisma.operatorArtifact.findMany({ where: { jobId }, select: { testRunId: true } }),
  ]);
  const ids = [...new Set([...tasks, ...artifacts].map((t) => t.testRunId).filter((x): x is string => !!x))];
  if (!ids.length) return [];
  return (await prisma.testRun.findMany({ where: { id: { in: ids }, projectId }, select: { id: true } })).map((r) => r.id);
}
