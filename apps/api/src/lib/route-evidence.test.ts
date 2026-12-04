import test from "node:test";
import assert from "node:assert/strict";
import { normalizeApplicationModel, type ApplicationModelPage, type PageAccess } from "./application-model.js";
import { classifyRedirectedRoute, isSpaFallbackPage, routeExistenceEvidence } from "./route-evidence.js";
import { computeCrawlKnowledgeUpdate } from "./app-knowledge.js";
import { buildQePlan } from "./qe-plan.js";

const AT = "2026-12-01T00:00:00.000Z";
const page = (route: string, access: Partial<PageAccess> & { state: PageAccess["state"] }, extra: Partial<ApplicationModelPage> = {}): ApplicationModelPage => ({
  routeHint: route, forms: [], signature: "s", firstSeenAt: AT, lastSeenAt: AT, lastChangedAt: AT, consecutiveMisses: 0,
  access: { httpStatus: 200, evidence: `HTTP 200`, source: "crawl", observedAt: AT, ...access }, ...extra,
});
const redirectToRoot = (route: string) => page(route, { state: "redirected", finalRoute: "/", evidence: `requested ${route}, landed on /` });
const landing = page("/", { state: "public" }, { observed: { title: "Landing", headings: ["Welcome"], actions: ["Get started"], fields: [], source: "crawl", observedAt: AT } });
const ctx = (titles: string[] = []) => ({ projectId: "p1", existingTestTitles: titles });
const plan = (pages: Record<string, ApplicationModelPage>, titles: string[] = [], extra: Record<string, unknown> = {}) =>
  buildQePlan({ jobId: "j", projectId: "p1", baseUrl: "https://app.example.test", store: normalizeApplicationModel({ pages, ...extra }), coverageRoutes: [], failing: [], existingTests: titles.map((title) => ({ title })), apiTestPaths: [], generatorCases: [], now: AT });

test("valid protected routes: 401/403, redirect to a sign-in path, or landing on a login form are auth barriers", () => {
  const store = normalizeApplicationModel({ pages: { "/": landing, "/login": page("/login", { state: "login_page" }) } });
  assert.equal(classifyRedirectedRoute(page("/admin", { state: "auth_required", httpStatus: 401, evidence: "HTTP 401 for /admin" }), store, ctx()).kind, "auth_barrier");
  assert.equal(classifyRedirectedRoute(page("/billing", { state: "auth_required", finalRoute: "/login", evidence: "/billing redirected to /login" }), store, ctx()).kind, "auth_barrier");
  assert.equal(classifyRedirectedRoute(page("/inbox", { state: "redirected", finalRoute: "/login", evidence: "requested /inbox, landed on /login" }), store, ctx()).kind, "auth_barrier");
  const p = plan({ "/": landing, "/admin": page("/admin", { state: "auth_required", httpStatus: 401, evidence: "HTTP 401 for /admin" }) });
  assert.equal(p.summary.byStatus.blocked_auth, 1);
  assert.match(p.scenarios.find((s) => s.status === "blocked_auth")!.blockedReason!, /Requires authentication \(HTTP 401/);
});

test("nonexistent route redirecting to / is NOT an auth block (no access-denied test, no blocked scenario)", () => {
  const p = plan({ "/": landing, "/pricing": redirectToRoot("/pricing"), "/operator": redirectToRoot("/operator") });
  assert.equal(p.summary.byStatus.blocked_auth, 0);
  assert.equal(p.scenarios.filter((s) => s.kind === "access_denied").length, 0);
  assert.deepEqual(p.summary.unverifiedRoutes?.map((u) => u.route).sort(), ["/operator", "/pricing"]);
  assert.match(p.summary.unverifiedRoutes![0].reason, /no evidence the route exists/);
});

test("an existing route redirecting to / stays protected (existence evidence + observed redirect)", () => {
  // Same observable behaviour as /pricing above - existence evidence is what differs (Bes /contacts).
  const p = plan({ "/": landing, "/contacts": redirectToRoot("/contacts") }, ["Page loads: /contacts"]);
  assert.equal(p.summary.byStatus.blocked_auth, 1);
  assert.equal(p.scenarios.filter((s) => s.kind === "access_denied").length, 1);
  // Still blocked until credentials provide evidence - but the reason no longer claims the route
  // exists or requires authentication on the strength of a redirect.
  const reason = p.scenarios.find((s) => s.status === "blocked_auth")!.blockedReason!;
  assert.match(reason, /a redirect alone shows neither that this route exists nor that it requires authentication/);
  assert.match(reason, /existing_test/, "the evidence it does have is still cited");
  assert.doesNotMatch(reason, /Likely requires authentication|this existing route/);
  assert.equal(p.summary.unverifiedRoutes?.length, 0);
});

test("route existence evidence: in-app links, authenticated observation; generated QE titles do not vouch", () => {
  const linked = normalizeApplicationModel({ pages: { "/": { ...landing, linksTo: ["/journal"] }, "/journal": redirectToRoot("/journal") } });
  assert.equal(routeExistenceEvidence("/journal", linked, ctx())[0].source, "in_app_link");
  assert.equal(classifyRedirectedRoute(linked.pages["/journal"], linked, ctx()).kind, "protected_existing");
  const authSeen = normalizeApplicationModel({ pages: { "/": landing, "/profile": redirectToRoot("/profile") }, authenticatedPages: { "/profile": page("/profile", { state: "public" }) } });
  assert.equal(classifyRedirectedRoute(authSeen.pages["/profile"], authSeen, ctx()).kind, "auth_barrier");
  const covered = normalizeApplicationModel({ pages: { "/": landing, "/emergency": redirectToRoot("/emergency") } });
  assert.equal(classifyRedirectedRoute(covered.pages["/emergency"], covered, { ...ctx(), coverageRoutes: ["/emergency"] }).kind, "protected_existing");
  // A previously generated "[qe:..]" access check for a phantom route is not evidence it exists.
  const phantom = normalizeApplicationModel({ pages: { "/": landing, "/pricing": redirectToRoot("/pricing") } });
  assert.equal(classifyRedirectedRoute(phantom.pages["/pricing"], phantom, ctx(["Anonymous access to /pricing is denied (lands on /) [qe:abc123]"])).kind, "unverified");
});

test("SPA fallback: a 200 page identical to / with no forms and no evidence is not planned", () => {
  const shell = { ...landing, routeHint: "/does-not-exist" };
  const store = normalizeApplicationModel({ pages: { "/": landing, "/does-not-exist": shell } });
  assert.equal(isSpaFallbackPage(shell, store, ctx()), true);
  assert.equal(isSpaFallbackPage(shell, store, ctx(["Page loads: /does-not-exist"])), false, "evidence keeps a real page");
  const p = plan({ "/": landing, "/does-not-exist": shell });
  assert.ok(p.summary.unverifiedRoutes?.some((u) => u.route === "/does-not-exist"));
  assert.equal(p.scenarios.filter((s) => s.route === "/does-not-exist").length, 0);
});

test("crawl knowledge records same-origin in-app links on observed pages (linksTo)", () => {
  const { next } = computeCrawlKnowledgeUpdate(normalizeApplicationModel({}), {
    scans: [{ url: "https://app.example.test/", status: 200, title: "Landing", links: ["https://app.example.test/journal", "/contacts?x=1", "https://other.example/x", "https://app.example.test/"] }],
    apiCalls: [], observedAt: AT,
  });
  assert.deepEqual(next.pages["/"].linksTo, ["/contacts", "/journal"]);
});

test("discovery seeds ignore routes claimed only by QE-generated tests (a phantom route cannot re-seed itself)", async () => {
  const { independentRouteClaims } = await import("./route-evidence.js");
  const claims = independentRouteClaims([
    "Anonymous access to /operator is denied (lands on /) [qe:0d73b3eb2eaf]",
    "Anonymous access to /agent/pages/:id is denied (lands on /) [qe:e1673db905a0]",
    "Page loads: /journal",
    "Navigate /profile → /emergency",
  ]);
  assert.deepEqual(claims, ["/emergency", "/journal", "/profile"]);
});

test("access checks: weak assurance without an observed challenge, full assurance with one; coverage keeps weak passes out of verified", async () => {
  const { scenarioCoverage } = await import("./qe-coverage.js");
  const weakPlan = plan({ "/": landing, "/contacts": redirectToRoot("/contacts") }, ["Page loads: /contacts"]);
  const weak = weakPlan.scenarios.find((s) => s.kind === "access_denied")!;
  assert.equal(weak.assurance, "weak");
  assert.match(weak.assuranceReason!, /No access challenge was observed .* unknown paths can land on \/ the same way/);
  const strongPlan = plan({ "/": landing, "/login": page("/login", { state: "login_page" }), "/inbox": page("/inbox", { state: "redirected", finalRoute: "/login", evidence: "requested /inbox, landed on /login" }) });
  assert.equal(strongPlan.scenarios.find((s) => s.kind === "access_denied")!.assurance, undefined, "a sign-in challenge discriminates");

  const generation = { tests: [{ scenarioId: weak.id, testTitle: `${weak.title} [qe:${weak.id}]` }], notGenerated: [] };
  const pass = scenarioCoverage(weakPlan, generation, [{ title: `${weak.title} [qe:${weak.id}]`, status: "passed" }]);
  const row = pass.scenarios.find((s) => s.scenarioId === weak.id)!;
  assert.equal(row.status, "observed", "the execution result is kept, as an observation");
  assert.equal(pass.counts.observed, 1);
  assert.equal(pass.counts.passed, 0, "not counted as verified functional coverage");
  assert.equal(pass.complete, false);
  const fail = scenarioCoverage(weakPlan, generation, [{ title: `${weak.title} [qe:${weak.id}]`, status: "failed", message: "content served" }]);
  assert.equal(fail.scenarios.find((s) => s.scenarioId === weak.id)!.status, "failed", "a failing weak check is still a real failure");
  const { computeOverallStatus, QE_STAGES } = await import("../runner/qe-orchestrator.js");
  const stages = QE_STAGES.map((key: string) => ({ key, outcome: key === "repair" ? "skipped" as const : "succeeded" as const }));
  const overall = computeOverallStatus(stages as any, pass);
  assert.equal(overall.status, "unverified", "nothing was verified - only observed");
  assert.match(overall.reason, /Verified 0\/2 planned scenarios; 1 weak observation\(s\) not counted as verified, 1 blocked/);
});
