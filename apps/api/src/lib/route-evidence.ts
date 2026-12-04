// Route provenance + access classification for planning (pure).
//
// A redirect is not evidence of authentication. Single-page apps commonly send every unknown
// path to "/" (catch-all fallback), so for a signed-out visitor a nonexistent route and a real
// protected page can look identical. A route is treated as access-controlled only with evidence:
//   - an access challenge: HTTP 401/403, a redirect onto a sign-in path, or landing on a page that
//     presents a login form, or the route seen WITH credentials while denied without them;
//   - or proof the route exists (in-app link, verified project repository, an existing
//     non-generated test, authenticated observation) AND signed-out visitors are sent away.
// Everything else is "unverified": recorded and reported, never counted as a blocked scenario.
import { pathMatches, routeClaimsFromTitles } from "./app-knowledge.js";
import { verifiedDeclaredRoutes, type ApplicationModelPage, type ApplicationModelStore } from "./application-model.js";

export type RouteExistenceEvidence =
  | { source: "in_app_link"; detail: string }
  | { source: "verified_repository"; detail: string }
  | { source: "existing_test"; detail: string }
  | { source: "test_coverage"; detail: string }
  | { source: "authenticated_observation"; detail: string };

export type RedirectClassification =
  /** An access challenge was observed - a real authentication barrier. */
  | { kind: "auth_barrier"; evidence: string[] }
  /** The route provably exists and signed-out visitors are sent elsewhere. */
  | { kind: "protected_existing"; evidence: string[] }
  /** Nothing shows the route exists - consistent with an unknown route / SPA fallback. */
  | { kind: "unverified"; reason: string };

export type UnverifiedRoute = { route: string; observed: string; reason: string };

type Ctx = { projectId: string; existingTestTitles: string[]; /** Routes the Brain links existing test coverage to. */ coverageRoutes?: string[] };

const same = (pattern: string, route: string) => pattern === route || pathMatches(pattern, route);

/** A test written by an earlier QE plan ([qe:<id>]): an output of planning, never independent evidence. */
export const isGeneratedQeTitle = (title: string) => /\[qe:[^\]]+\]/.test(title);

/**
 * Routes claimed by test titles that are independent of earlier QE plans. Used to seed discovery:
 * a phantom route (e.g. another application's path) must not keep re-seeding the crawl through
 * the access check that was generated for it.
 */
export const independentRouteClaims = (titles: string[], max = 50) => routeClaimsFromTitles(titles.filter((t) => !isGeneratedQeTitle(t)), max);

/** Evidence, independent of how the route responded, that it is part of this application. */
export function routeExistenceEvidence(route: string, store: ApplicationModelStore, ctx: Ctx): RouteExistenceEvidence[] {
  const out: RouteExistenceEvidence[] = [];
  const linkers = [...Object.values(store.pages), ...Object.values(store.authenticatedPages ?? {})]
    .filter((p) => p.routeHint !== route && p.consecutiveMisses === 0 && (p.linksTo ?? []).some((l) => same(l, route)))
    .map((p) => p.routeHint);
  if (linkers.length) out.push({ source: "in_app_link", detail: `linked from ${[...new Set(linkers)].slice(0, 3).join(", ")}` });
  const auth = store.authenticatedPages?.[route];
  if (auth?.access?.state === "public") out.push({ source: "authenticated_observation", detail: `observed while signed in (${auth.access.observedAt})` });
  const declared = verifiedDeclaredRoutes(store, ctx.projectId);
  const decl = declared?.uiRoutes.find((r) => same(r.path, route));
  if (decl) out.push({ source: "verified_repository", detail: `${declared!.identityKey}: ${decl.file}` });
  // Generated QE tests are outputs of earlier plans, not independent evidence - excluded so a
  // phantom route cannot vouch for itself through its own generated access check.
  const titles = ctx.existingTestTitles.filter((t) => !isGeneratedQeTitle(t));
  const claimed = titles.filter((t) => routeClaimsFromTitles([t], 20).some((r) => same(r, route)));
  if (claimed.length) out.push({ source: "existing_test", detail: `${claimed.length} existing test(s), e.g. "${claimed[0].slice(0, 80)}"` });
  if ((ctx.coverageRoutes ?? []).some((r) => same(r, route))) out.push({ source: "test_coverage", detail: "existing test coverage is linked to this route" });
  return out;
}

export function classifyRedirectedRoute(page: ApplicationModelPage, store: ApplicationModelStore, ctx: Ctx): RedirectClassification {
  const access = page.access!;
  const route = page.routeHint;
  const challenge: string[] = [];
  if (access.state === "auth_required") challenge.push(access.evidence);
  const landing = access.finalRoute ? store.pages[access.finalRoute] : undefined;
  if (access.state === "redirected" && landing?.access?.state === "login_page") challenge.push(`${access.evidence} (${access.finalRoute} presents a login form)`);
  if (store.authenticatedPages?.[route]?.access?.state === "public") challenge.push("content reachable only with approved credentials");
  if (challenge.length) return { kind: "auth_barrier", evidence: challenge };
  const exists = routeExistenceEvidence(route, store, ctx);
  if (exists.length) return { kind: "protected_existing", evidence: [access.evidence, ...exists.map((e) => `${e.source}: ${e.detail}`)] };
  return { kind: "unverified", reason: `${access.evidence}; no evidence the route exists (no in-app link, verified repository, existing test or test coverage) - consistent with an unknown route or SPA fallback, so it is not treated as access-controlled` };
}

/**
 * A 200 response whose observed content is indistinguishable from the root page, with no forms
 * and no independent existence evidence, is the SPA shell serving an unknown path (soft 404).
 */
export function isSpaFallbackPage(page: ApplicationModelPage, store: ApplicationModelStore, ctx: Ctx): boolean {
  if (page.routeHint === "/" || page.access?.state !== "public" || page.forms.length) return false;
  const root = store.pages["/"];
  if (!root?.observed || !page.observed) return false;
  const shape = (p: ApplicationModelPage) => JSON.stringify([p.observed?.title ?? "", p.observed?.headings ?? [], p.observed?.actions ?? [], p.observed?.fields ?? []]);
  if (shape(page) !== shape(root)) return false;
  return routeExistenceEvidence(page.routeHint, store, ctx).length === 0;
}
