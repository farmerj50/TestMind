// Project isolation for repository inspection: two independent projects, one attempted
// cross-project inspection. Runs against the local dev database (same convention as the other
// DB-backed suites) and the real local git checkout.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { prisma } from "../prisma.js";
import { checkRepositoryBinding, githubIdentity, identityFromRepoRef, identityOfLocalCheckout, projectRepositoryBindings, verifyRepositoryForProject } from "./repository-identity.js";
import { declaredFingerprint, mergeDeclaredRoutes, recordDeclaredRoutes, UnverifiedRepositoryError } from "./app-knowledge-store.js";
import { normalizeApplicationModel, verifiedDeclaredRoutes, type DeclaredRoutes } from "./application-model.js";
import { buildQePlan } from "./qe-plan.js";

const OWNER = `iso-owner-${process.pid}`;
const ids: { app?: string; tool?: string } = {};
const sample = (repo: string): DeclaredRoutes => ({ repo, inspectedAt: "2026-12-01T00:00:00.000Z", source: "repository", uiRoutes: [{ path: "/operator", file: "apps/web/src/routes/AppRoutes.tsx" }, { path: "/recorder", file: "apps/web/src/routes/AppRoutes.tsx" }], apiRoutes: [{ method: "GET", path: "/health", file: "apps/api/src/index.ts" }], testFiles: ["a.spec.ts"], truncated: false });

before(async () => {
  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  // Project A: an application known only by its URL (like Bes) - no repository bound.
  ids.app = (await prisma.project.create({ data: { name: "Isolation app", repoUrl: "https://app.example.test", ownerId: OWNER } })).id;
  // Project B: bound to a GitHub repository through its repoUrl.
  ids.tool = (await prisma.project.create({ data: { name: "Isolation tool", repoUrl: "https://github.com/Example-Org/Tool-Repo.git", ownerId: OWNER } })).id;
});
after(async () => {
  await prisma.project.deleteMany({ where: { id: { in: [ids.app!, ids.tool!] } } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
});

test("identity comes from the repository, not its name; bindings come from the project", async () => {
  assert.equal(identityFromRepoRef("https://github.com/Example-Org/Tool-Repo.git")?.key, "github:example-org/tool-repo");
  assert.equal(identityFromRepoRef("git@github.com:example-org/tool-repo")?.key, "github:example-org/tool-repo");
  assert.equal(identityFromRepoRef("https://app.example.test"), null);
  assert.deepEqual(await projectRepositoryBindings(ids.app!), []);
  assert.deepEqual(await projectRepositoryBindings(ids.tool!), [{ key: "github:example-org/tool-repo", basis: "project_repo_url" }]);
  // The local TestMind checkout is identified by its git origin, whatever it is called.
  const local = await identityOfLocalCheckout(path.resolve(process.cwd(), "..", ".."), "testmind");
  assert.ok(local.key.startsWith("github:") || local.key.startsWith("local:"));
});

test("cross-project inspection: a repository bound to project B is rejected for project A and never merged", async () => {
  const toolRepo = githubIdentity("example-org", "tool-repo");
  const forA = await verifyRepositoryForProject(ids.app!, toolRepo);
  assert.equal(forA.status, "rejected");
  assert.match((forA as any).reason, /not associated with this project/);
  const forB = await verifyRepositoryForProject(ids.tool!, toolRepo);
  assert.equal(forB.status, "verified");

  // The local TestMind checkout (what contaminated Bes) is rejected for an unbound application project.
  const local = await identityOfLocalCheckout(path.resolve(process.cwd(), "..", ".."), "testmind");
  assert.equal((await verifyRepositoryForProject(ids.app!, local)).status, "rejected");

  // Defense in depth: the store refuses unverified data and data verified for another project.
  await assert.rejects(recordDeclaredRoutes(ids.app!, sample("testmind")), UnverifiedRepositoryError);
  const verifiedForB = { ...sample("example-org/tool-repo"), identityKey: toolRepo.key, projectId: ids.tool!, verification: { status: "verified" as const, basis: "project_repo_url" as const, checkedAt: "x" } };
  await assert.rejects(recordDeclaredRoutes(ids.app!, verifiedForB), UnverifiedRepositoryError);
  const appModel = normalizeApplicationModel((await prisma.project.findUnique({ where: { id: ids.app! }, select: { applicationModel: true } }))!.applicationModel);
  assert.equal(appModel.declared, undefined, "project A's knowledge must be untouched");

  // Project B records it, and an identical re-inspection is a no-op (idempotent).
  assert.equal(await recordDeclaredRoutes(ids.tool!, verifiedForB), "recorded");
  assert.equal(await recordDeclaredRoutes(ids.tool!, { ...verifiedForB, inspectedAt: "2026-12-02T00:00:00.000Z" }), "unchanged");
  const toolModel = normalizeApplicationModel((await prisma.project.findUnique({ where: { id: ids.tool! }, select: { applicationModel: true } }))!.applicationModel);
  assert.equal(verifiedDeclaredRoutes(toolModel, ids.tool!)?.uiRoutes.length, 2);
  assert.equal(verifiedDeclaredRoutes(toolModel, ids.app!), null, "a record verified for B is never usable as A's");
});

test("a rebound repository replaces declared routes and keeps bounded history", () => {
  const a = githubIdentity("org", "one"), b = githubIdentity("org", "two");
  const v = (d: DeclaredRoutes, key: string) => ({ ...d, identityKey: key, projectId: "p1", verification: { status: "verified" as const, basis: "github_integration" as const, checkedAt: "x" } });
  let store = normalizeApplicationModel({});
  store = mergeDeclaredRoutes(store, "p1", v(sample("one"), a.key)).store;
  const second = mergeDeclaredRoutes(store, "p1", v({ ...sample("two"), uiRoutes: [{ path: "/x", file: "f" }] }, b.key));
  assert.equal(second.outcome, "recorded");
  assert.equal(second.store.declared?.identityKey, b.key);
  assert.deepEqual(second.store.declared?.history?.map((h) => h.identityKey), [a.key]);
  assert.equal(declaredFingerprint(sample("x")), declaredFingerprint({ ...sample("y"), uiRoutes: [...sample("y").uiRoutes].reverse() }));
});

test("legacy/unverified declared routes never create scenarios or count as blocked", () => {
  const store = normalizeApplicationModel({ declared: sample("testmind") }); // exactly the Bes contamination shape
  const plan = buildQePlan({ jobId: "j", projectId: "p-app", baseUrl: "https://app.example.test", store, coverageRoutes: [], failing: [], existingTests: [], apiTestPaths: [], generatorCases: [], now: "2026-12-01T00:00:00.000Z" });
  assert.equal(plan.scenarios.filter((s) => s.title.startsWith("Verify declared route")).length, 0);
  assert.equal(plan.summary.byStatus.blocked_unverifiable, 0);
  assert.equal(plan.summary.ignoredDeclaredRoutes, 2);
  const binding = checkRepositoryBinding(githubIdentity("o", "r"), [], "p");
  assert.equal(binding.status, "rejected");
});
