// First-class identities. A machine caller is a ServicePrincipal of ONE organization, with
// explicit scopes and per-project permissions; it never acts as a human user.
export type UserPrincipal = { kind: "user"; userId: string };
export type ServicePrincipalCtx = { kind: "service"; principalId: string; orgId: string; scopes: string[]; apiKeyId: string; name: string };
export type Principal = UserPrincipal | ServicePrincipalCtx;

export const SCOPES = [
  "projects:read",
  "requirements:write",
  "analyses:write",
  "qe:read",
  "qe:write",
  "executions:read",
  "executions:write",
  "artifacts:read",
  "repairs:write",
  "quality:read",
  "entitlements:read",
  "licenses:validate",
  "webhooks:manage",
] as const;
export type Scope = (typeof SCOPES)[number];

export const PROJECT_PERMISSIONS = ["read", "execute", "repair", "manage"] as const;
export type ProjectPermission = (typeof PROJECT_PERMISSIONS)[number];

export function hasScope(p: ServicePrincipalCtx, scope: Scope): boolean {
  return p.scopes.includes(scope);
}

/**
 * Permission hierarchy: "manage" implies everything; "execute" and "repair" each imply "read"
 * (a principal that may start or repair work must be able to see that work and its results).
 */
export function grantAllows(perms: string[], need: ProjectPermission): boolean {
  if (perms.includes("manage") || perms.includes(need)) return true;
  return need === "read" && (perms.includes("execute") || perms.includes("repair"));
}

/** Audit actor for a principal. */
export function actorOf(p: Principal) {
  return p.kind === "user" ? { type: "user" as const, id: p.userId } : { type: "service" as const, id: p.principalId };
}
