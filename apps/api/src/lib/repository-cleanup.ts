// Plans removal of repository-derived knowledge that was never verified as this project's source
// (e.g. TestMind's own routes recorded into the Bes project). Pure: computes the exact proposed
// change from provenance; it never decides on route names alone.
//
// Removed:
//   - the `declared` block, when it is not verified for this project (verifiedDeclaredRoutes);
//   - pages that exist ONLY because those declared routes seeded a crawl: the route is in the
//     unverified declared set, the page has no observed content and no forms, it did not render
//     (redirected / unreachable / no access record), it was not observed while signed in, and no
//     independent evidence shows the route exists (in-app link, test coverage, non-generated test).
//   - pages that exist ONLY because a generated QE test claimed the route and seeded a crawl (e.g.
//     "/agent/pages" from "Anonymous access to /agent/pages/:id is denied [qe:...]"): same
//     never-rendered / no-independent-evidence conditions. Generated tests are not evidence.
// Archived (never deleted - execution history is preserved): generated QE test cases whose every
// claimed route is removed by this plan. Non-generated tests are never touched.
// Kept: everything else - including declared-overlapping pages that WERE observed (e.g. "/").
import { createHash } from "node:crypto";
import { verifiedDeclaredRoutes, type ApplicationModelStore } from "./application-model.js";
import { pathMatches, routeClaimsFromTitles } from "./app-knowledge.js";
import { isGeneratedQeTitle, routeExistenceEvidence } from "./route-evidence.js";

export type CleanupPlan = {
  projectId: string;
  declared: null | { repo: string; inspectedAt: string; identityKey: string | null; uiRoutes: number; apiRoutes: number; testFiles: number; reason: string };
  removePages: Array<{ route: string; access: string; observedBy: string | null; reason: string }>;
  keepOverlappingPages: Array<{ route: string; reason: string }>;
  /** Generated QE test cases set to status "archived" (results and history are kept). */
  archiveTestCases: Array<{ id: string; title: string; routes: string[]; reason: string }>;
  untouchedSections: Record<string, number>;
  /** Digest of the exact proposed change; --apply must present it. */
  planDigest: string;
};

export function modelSha256(model: unknown): string {
  return createHash("sha256").update(JSON.stringify(model ?? null)).digest("hex");
}

export function planUnverifiedRepositoryCleanup(store: ApplicationModelStore, projectId: string, ctx: { existingTestTitles: string[]; coverageRoutes: string[]; testCases?: Array<{ id: string; title: string; status?: string }> }): CleanupPlan {
  const d = store.declared;
  const plan: CleanupPlan = { projectId, declared: null, removePages: [], keepOverlappingPages: [], archiveTestCases: [], untouchedSections: {}, planDigest: "" };
  const unverifiedDeclared = !!d && !verifiedDeclaredRoutes(store, projectId);
  if (d && unverifiedDeclared) {
    plan.declared = {
      repo: d.repo, inspectedAt: d.inspectedAt, identityKey: d.identityKey ?? null,
      uiRoutes: d.uiRoutes.length, apiRoutes: d.apiRoutes.length, testFiles: d.testFiles.length,
      reason: d.verification?.status === "verified" ? `verified for a different project (${d.projectId})` : "no verified repository identity bound to this project",
    };
  }
  const declaredUi = new Set(unverifiedDeclared ? d!.uiRoutes.map((r) => r.path) : []);
  // Routes claimed ONLY by generated QE tests (outputs of earlier plans, never evidence).
  const generatedClaims = new Set(routeClaimsFromTitles((ctx.testCases ?? []).map((t) => t.title).filter(isGeneratedQeTitle), 500));
  const evidenceCtx = { projectId, existingTestTitles: ctx.existingTestTitles, coverageRoutes: ctx.coverageRoutes };
  // Evidence is evaluated against the store WITHOUT the unverified declared block.
  const withoutDeclared: ApplicationModelStore = unverifiedDeclared ? { ...store, declared: undefined } : store;
  for (const page of Object.values(store.pages)) {
    const fromDeclared = declaredUi.has(page.routeHint);
    const fromGeneratedClaim = !fromDeclared && generatedClaims.has(page.routeHint);
    if (!fromDeclared && !fromGeneratedClaim) continue;
    const state = page.access?.state ?? "none";
    const rendered = !!page.observed || page.forms.length > 0 || state === "public" || state === "login_page";
    if (page.routeHint === "/" || rendered) { plan.keepOverlappingPages.push({ route: page.routeHint, reason: `observed on the application (${state}${page.observed ? ", content recorded" : ""}${page.forms.length ? ", forms recorded" : ""})` }); continue; }
    if (store.authenticatedPages?.[page.routeHint]) { plan.keepOverlappingPages.push({ route: page.routeHint, reason: "observed while signed in" }); continue; }
    const evidence = routeExistenceEvidence(page.routeHint, withoutDeclared, evidenceCtx);
    if (evidence.length) { plan.keepOverlappingPages.push({ route: page.routeHint, reason: `independent evidence: ${evidence.map((e) => e.source).join(", ")}` }); continue; }
    plan.removePages.push({
      route: page.routeHint, access: page.access?.evidence ?? state, observedBy: page.access?.runId ?? null,
      reason: fromDeclared
        ? "only known from the unverified repository inspection; never rendered and no independent evidence it exists"
        : "only known because a generated QE test named it and seeded a crawl; never rendered (unknown paths land on the same page) and no independent evidence it exists",
    });
  }
  plan.removePages.sort((a, b) => a.route.localeCompare(b.route));
  plan.keepOverlappingPages.sort((a, b) => a.route.localeCompare(b.route));
  const removed = [...new Set(plan.removePages.map((p) => p.route))];
  const isRemoved = (r: string) => removed.some((p) => p === r || pathMatches(p, r));
  for (const t of ctx.testCases ?? []) {
    if (!isGeneratedQeTitle(t.title) || t.status === "archived") continue;
    const routes = routeClaimsFromTitles([t.title], 20);
    if (routes.length && routes.every(isRemoved)) plan.archiveTestCases.push({ id: t.id, title: t.title, routes, reason: "generated QE test for a route removed by this cleanup; archived (status only) - its execution history is kept" });
  }
  plan.archiveTestCases.sort((a, b) => a.title.localeCompare(b.title));
  const after: ApplicationModelStore = { ...(plan.declared ? { ...store, declared: undefined } : store), pages: Object.fromEntries(Object.entries(store.pages).filter(([r]) => !removed.includes(r))) };
  plan.untouchedSections = sectionSizes(after);
  plan.planDigest = createHash("sha256").update(JSON.stringify({ declared: plan.declared, pages: removed, archive: plan.archiveTestCases.map((t) => t.id) })).digest("hex");
  return plan;
}

/** Applies exactly the plan computed for this store (used only after explicit approval). */
export function applyCleanupPlan(store: ApplicationModelStore, plan: CleanupPlan): ApplicationModelStore {
  const removed = new Set(plan.removePages.map((p) => p.route));
  const { declared: _drop, ...rest } = store;
  return { ...(plan.declared ? rest : store), pages: Object.fromEntries(Object.entries(store.pages).filter(([r]) => !removed.has(r))) } as ApplicationModelStore;
}

function sectionSizes(store: ApplicationModelStore): Record<string, number> {
  return Object.fromEntries(Object.entries(store).filter(([, v]) => v && typeof v === "object").map(([k, v]) => [k, Array.isArray(v) ? v.length : Object.keys(v as object).length]));
}
