// Approval gate for Operator security jobs.
//
// Previously the gate was created only when the job had a human requestedBy, so a security job
// without one (legacy rows, system-created jobs, service principals) ran active scans with NO
// human approval. Now: whenever the scan configuration requires approval, the job is gated -
// regardless of who started it. The approval is recorded against the requester when there is one,
// otherwise against "service" / "system"; humans approve it through job-access.ts (the project
// owner, or an org owner/admin, oversee jobs with no human requester).
export function securityApprovalRequester(needsApproval: boolean, job: { requestedBy: string | null; actorType?: string | null }): string | null {
  if (!needsApproval) return null;
  return job.requestedBy ?? (job.actorType === "service" ? "service" : "system");
}
