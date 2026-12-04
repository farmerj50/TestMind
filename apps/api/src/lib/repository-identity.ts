// Repository identity + project binding for repository inspection.
//
// Access and attribution are different questions. qe-run-access answers "may this run read the
// repository?"; this module answers "does this repository describe THIS project's application?".
// Only a repository the project is durably bound to - its GitHub integration or a GitHub
// Project.repoUrl - may write declared routes into that project's Application Brain. A repository
// a run can merely read (the local TestMind checkout, or any repo the owner's GitHub account can
// see) is not evidence about the project's application and is rejected, never merged.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { prisma } from "../prisma.js";
import { parseGitHubRepo } from "./qe-run-access.js";

const run = promisify(execFile);

export type RepositoryIdentity =
  | { provider: "github"; owner: string; repo: string; key: string }
  /** A checkout with no resolvable GitHub origin: identity is the checkout, never matchable to a project. */
  | { provider: "local"; label: string; key: string };

export type RepositoryBinding = { key: string; basis: "github_integration" | "project_repo_url" };

export type RepositoryVerification =
  | { status: "verified"; basis: RepositoryBinding["basis"]; checkedAt: string; projectId: string }
  | { status: "rejected"; reason: string; checkedAt: string; projectId: string };

export function githubIdentity(owner: string, repo: string): RepositoryIdentity {
  return { provider: "github", owner, repo, key: `github:${owner.toLowerCase()}/${repo.toLowerCase().replace(/\.git$/, "")}` };
}

/** Identity of a URL/slug, or null when it does not name a GitHub repository. */
export function identityFromRepoRef(ref: string | null | undefined): RepositoryIdentity | null {
  const parsed = ref ? parseGitHubRepo(ref) : null;
  return parsed ? githubIdentity(parsed.owner, parsed.repo) : null;
}

/** Identity of a local checkout, from its git origin remote (never from a directory or project name). */
export async function identityOfLocalCheckout(root: string, label: string): Promise<RepositoryIdentity> {
  const remote = await run("git", ["-C", root, "config", "--get", "remote.origin.url"], { timeout: 5000 }).then((r) => r.stdout.trim()).catch(() => "");
  return identityFromRepoRef(remote) ?? { provider: "local", label, key: `local:${createHash("sha1").update(root).digest("hex").slice(0, 16)}` };
}

/** Pure: is the inspected identity one of the project's durable bindings? */
export function checkRepositoryBinding(identity: RepositoryIdentity, bindings: RepositoryBinding[], projectId: string, now = new Date().toISOString()): RepositoryVerification {
  const match = bindings.find((b) => b.key === identity.key);
  if (match) return { status: "verified", basis: match.basis, checkedAt: now, projectId };
  const named = identity.provider === "github" ? `${identity.owner}/${identity.repo}` : `local checkout "${identity.label}" (no GitHub origin)`;
  const bound = bindings.length ? `it is bound to ${bindings.map((b) => b.key.replace(/^github:/, "")).join(", ")}` : "it has no repository bound (no GitHub integration and no GitHub repository URL)";
  return { status: "rejected", checkedAt: now, projectId, reason: `Repository ${named} is not associated with this project - ${bound}. Its routes describe a different application and were not added to this project's knowledge.` };
}

/** The repositories a project is durably bound to (no network access). */
export async function projectRepositoryBindings(projectId: string): Promise<RepositoryBinding[]> {
  const [project, integrations] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { repoUrl: true } }),
    prisma.integration.findMany({ where: { projectId, provider: "github", enabled: true }, select: { config: true } }),
  ]);
  const out: RepositoryBinding[] = [];
  for (const i of integrations) {
    const cfg = (i.config ?? {}) as Record<string, unknown>;
    if (typeof cfg.owner === "string" && typeof cfg.repo === "string" && cfg.owner && cfg.repo) out.push({ key: githubIdentity(cfg.owner, cfg.repo).key, basis: "github_integration" });
  }
  const fromUrl = identityFromRepoRef(project?.repoUrl);
  if (fromUrl && !out.some((b) => b.key === fromUrl.key)) out.push({ key: fromUrl.key, basis: "project_repo_url" });
  return out;
}

export async function verifyRepositoryForProject(projectId: string, identity: RepositoryIdentity): Promise<RepositoryVerification> {
  return checkRepositoryBinding(identity, await projectRepositoryBindings(projectId), projectId);
}
