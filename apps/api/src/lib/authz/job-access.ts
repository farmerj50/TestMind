// Human access to Operator jobs (legacy Clerk routes).
//
// User-created jobs: EXACTLY the existing rules, unchanged -
//   "operator" routes: job.requestedBy === userId
//   "qe" routes:       job.requestedBy === userId AND project.ownerId === userId
// Jobs with no human requester - service-created (actorType = "service") or ownerless legacy /
// system jobs (requestedBy = null) - are overseen (view, approve gates, cancel) through ownership:
// the project owner, or an owner/admin of the organization the project is attached to. Nobody else.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";

export type JobRule = "operator" | "qe";
type JobLike = { requestedBy: string | null; actorType?: string | null; projectId: string };
type ProjectLike = { ownerId: string; orgId: string | null };

/** Pure decision (orgRole = the user's role in the project's org, if any). */
const needsOversight = (job: JobLike) => job.actorType === "service" || job.requestedBy == null;

export function jobAccessDecision(userId: string, job: JobLike, project: ProjectLike | null, orgRole: string | null, rule: JobRule): boolean {
  if (needsOversight(job)) {
    if (!project) return false;
    return project.ownerId === userId || (!!project.orgId && (orgRole === "owner" || orgRole === "admin"));
  }
  if (rule === "qe") return job.requestedBy === userId && project?.ownerId === userId;
  return job.requestedBy === userId;
}

export async function canAccessOperatorJob(userId: string, job: JobLike & { project?: Partial<ProjectLike> | null }, rule: JobRule): Promise<boolean> {
  // Fast path for the unchanged user-job rule on "operator" routes (no extra queries).
  if (!needsOversight(job) && rule === "operator") return job.requestedBy === userId;
  const project = job.project && typeof job.project.ownerId === "string" && "orgId" in job.project
    ? (job.project as ProjectLike)
    : await prisma.project.findUnique({ where: { id: job.projectId }, select: { ownerId: true, orgId: true } });
  let orgRole: string | null = null;
  if (needsOversight(job) && project?.orgId && project.ownerId !== userId) {
    orgRole = (await prisma.organizationMember.findUnique({ where: { orgId_userId: { orgId: project.orgId, userId } }, select: { role: true } }))?.role ?? null;
  }
  return jobAccessDecision(userId, job, project, orgRole, rule);
}

/** List filter: jobs with no human requester in projects/orgs this user oversees. */
export function serviceJobOversightWhere(userId: string): Prisma.OperatorJobWhereInput {
  return {
    OR: [{ actorType: "service" }, { requestedBy: null }],
    project: { OR: [{ ownerId: userId }, { org: { members: { some: { userId, role: { in: ["owner", "admin"] } } } } }] },
  };
}
