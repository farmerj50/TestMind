import test from "node:test";
import assert from "node:assert/strict";
import { normalizeApplicationModel, type ApplicationModelPage } from "./application-model.js";
import { applyCleanupPlan, planUnverifiedRepositoryCleanup } from "./repository-cleanup.js";

const AT = "2026-12-01T00:00:00.000Z";
const pg = (route: string, extra: Partial<ApplicationModelPage> = {}): ApplicationModelPage => ({ routeHint: route, forms: [], signature: "s", firstSeenAt: AT, lastSeenAt: AT, lastChangedAt: AT, consecutiveMisses: 0, ...extra });
const redirected = (route: string) => pg(route, { access: { state: "redirected", finalRoute: "/", httpStatus: 200, evidence: `requested ${route}, landed on /`, source: "crawl", observedAt: AT, runId: "run1" } });

// Bes-shaped contamination: TestMind routes declared from an unverified "testmind" inspection.
const store = normalizeApplicationModel({
  declared: { repo: "testmind", inspectedAt: AT, source: "repository", uiRoutes: ["/", "/pricing", "/operator", "/contacts", "/signin"].map((p) => ({ path: p, file: "AppRoutes.tsx" })), apiRoutes: [{ method: "GET", path: "/health", file: "x" }], testFiles: [], truncated: false },
  pages: {
    "/": pg("/", { access: { state: "public", httpStatus: 200, evidence: "HTTP 200", source: "crawl", observedAt: AT }, observed: { headings: [], actions: [], fields: [], source: "crawl", observedAt: AT } }),
    "/pricing": redirected("/pricing"),
    "/operator": redirected("/operator"),
    "/contacts": redirected("/contacts"), // real app route that happens to share a TestMind name
    "/journal": redirected("/journal"),   // real app route, not declared
  },
  stories: { s1: { key: "s1" } },
  testLinks: { t1: { routeHint: "/", testCaseId: "t1" } },
});

test("dry-run plan removes only unverified declared data and the pages it alone created", () => {
  const plan = planUnverifiedRepositoryCleanup(store, "bes", { existingTestTitles: ["Page loads: /contacts", "Anonymous access to /pricing is denied [qe:abc]"], coverageRoutes: [] });
  assert.equal(plan.declared?.uiRoutes, 5);
  assert.deepEqual(plan.removePages.map((p) => p.route), ["/operator", "/pricing"]);
  assert.deepEqual(plan.keepOverlappingPages.map((p) => p.route), ["/", "/contacts"]);
  assert.match(plan.keepOverlappingPages.find((p) => p.route === "/contacts")!.reason, /existing_test/);
  const after = applyCleanupPlan(store, plan);
  assert.equal(after.declared, undefined);
  assert.deepEqual(Object.keys(after.pages).sort(), ["/", "/contacts", "/journal"]);
  assert.deepEqual(after.stories, store.stories, "unrelated sections untouched");
  assert.deepEqual(after.testLinks, store.testLinks);
});

test("a verified declared block is never proposed for cleanup", () => {
  const verified = normalizeApplicationModel({ ...store, declared: { ...store.declared!, identityKey: "github:o/r", projectId: "bes", verification: { status: "verified", basis: "project_repo_url", checkedAt: AT } } });
  const plan = planUnverifiedRepositoryCleanup(verified, "bes", { existingTestTitles: [], coverageRoutes: [] });
  assert.equal(plan.declared, null);
  assert.deepEqual(plan.removePages, []);
});

test("pages seeded only by generated QE tests are removed; their generated tests are ARCHIVED, never deleted; real tests untouched", () => {
  const seeded = normalizeApplicationModel({ ...store, pages: { ...store.pages, "/agent/pages": redirected("/agent/pages") } });
  const testCases = [
    { id: "g1", title: "Anonymous access to /agent/pages/:id is denied (lands on /) [qe:e1673db905a0]", status: "active" },
    { id: "g2", title: "Anonymous access to /operator is denied (lands on /) [qe:0d73b3eb2eaf]", status: "active" },
    { id: "g3", title: "Anonymous access to /contacts is denied (lands on /) [qe:31173381cd8b]", status: "active" },
    { id: "g4", title: "Anonymous access to /pricing is denied (lands on /) [qe:82893854b8ee]", status: "archived" },
    { id: "h1", title: "Navigate /operator → /", status: "active" },
  ];
  const plan = planUnverifiedRepositoryCleanup(seeded, "bes", { existingTestTitles: ["Page loads: /contacts"], coverageRoutes: [], testCases });
  assert.deepEqual(plan.removePages.map((p) => p.route), ["/agent/pages", "/operator", "/pricing"]);
  assert.match(plan.removePages.find((p) => p.route === "/agent/pages")!.reason, /generated QE test named it/);
  assert.deepEqual(plan.archiveTestCases.map((t) => t.id).sort(), ["g1", "g2"], "only generated tests whose every route is removed; already-archived and real tests untouched");
  assert.ok(plan.keepOverlappingPages.some((p) => p.route === "/contacts"), "a route with independent evidence is kept even when a generated test names it");
  assert.match(plan.planDigest, /^[0-9a-f]{64}$/);
  const again = planUnverifiedRepositoryCleanup(seeded, "bes", { existingTestTitles: ["Page loads: /contacts"], coverageRoutes: [], testCases });
  assert.equal(again.planDigest, plan.planDigest, "deterministic");
  const changed = planUnverifiedRepositoryCleanup(seeded, "bes", { existingTestTitles: ["Page loads: /contacts"], coverageRoutes: [], testCases: testCases.slice(1) });
  assert.notEqual(changed.planDigest, plan.planDigest, "any change to the reviewed plan changes the digest (apply refuses)");
  // "/journal" is redirected and has no evidence here, but nothing generated claims it: kept as is.
  assert.ok(!plan.removePages.some((p) => p.route === "/journal"));
});
