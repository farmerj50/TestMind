// TestMind public integration API v1 (machine principals only).
//
// Registered ONLY when TM_PUBLIC_API_ENABLED=1 (index.ts). Works on a bare Fastify instance (no
// Clerk) so it can be tested in isolation. Per request:
//   authenticate API key -> ServicePrincipal -> scope -> org license/feature gate -> rate limit
//   -> zod validation -> scoped resource resolution (org + grant + permission; 404 conceal)
//   -> idempotency (mutations) -> service layer (admission in the same tx) -> org audit
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z, type ZodTypeAny } from "zod";
import { prisma } from "../../prisma.js";
import { authenticateApiKey } from "../../lib/authz/api-keys.js";
import { hasScope, type Scope, type ServicePrincipalCtx } from "../../lib/authz/principal.js";
import { authorizeProject, grantedProjectIds, resolveOperatorJob, runIdsOfJob } from "../../lib/authz/scoped-resources.js";
import { hasFeature, resolveEntitlements, type Entitlements } from "../../lib/licensing/entitlements.js";
import { publishOutbox, releaseSource, type Publisher } from "../../lib/licensing/admission.js";
import { recordOrgAudit } from "../../lib/org-audit.js";
import { configuredPublicKeys, tokenHash, verifyLicense } from "../../lib/licensing/token.js";
import { getProjectKnowledge, recordUserStory } from "../../lib/app-knowledge-store.js";
import { normalizeApplicationModel } from "../../lib/application-model.js";
import { qeContextOf, cancelQeRun, pauseQeRun, resumeQeRun } from "../../runner/qe-orchestrator.js";
import { redactForCopilot } from "../../lib/copilot/redact.js";
import { ArtifactTooLarge, ARTIFACT_LIMITS, listRunArtifacts, readRunArtifact } from "./artifacts.js";
import { API_VERSION, ApiError, errorBody, memoryRateLimiter, notFound, requestHash, withIdempotency, type RateLimiter } from "./http.js";
import { createExecution, createQeRunForService, eventsFor, evidenceFor, executionOutcome, executionView, resultsForRuns, retryExecution, toJUnit } from "./services.js";

declare module "fastify" {
  interface FastifyRequest { tmPrincipal?: ServicePrincipalCtx; tmEntitlements?: Entitlements; tmRequestId?: string }
}

export type V1Options = {
  rateLimiter?: RateLimiter;
  rateLimitPerMinute?: number;
  publisher?: Publisher | null;
  /** Side-effect hooks for cancellation (default: Redis cancel key + BullMQ removal via runner/queue). */
  cancelDeps?: { setCancelKey(runId: string): Promise<void>; removeQueuedRun(runId: string): Promise<void>; removeQueuedJob(jobId: string): Promise<void> };
  /** Registered routes, for OpenAPI parity checks. */
  onRoute?: (method: string, url: string) => void;
};

type RouteDef<B extends ZodTypeAny | undefined, Q extends ZodTypeAny | undefined> = {
  method: "GET" | "POST" | "DELETE";
  url: string;
  scope: Scope;
  /** Mutations that create work require Idempotency-Key and are audited. */
  mutation?: "work" | "write";
  body?: B;
  query?: Q;
  handler: (ctx: { req: FastifyRequest; reply: FastifyReply; p: ServicePrincipalCtx; ent: Entitlements; body: B extends ZodTypeAny ? z.infer<B> : undefined; query: Q extends ZodTypeAny ? z.infer<Q> : undefined; params: Record<string, string> }) => Promise<unknown>;
};

export default async function publicApiV1(app: FastifyInstance, opts: V1Options) {
  const limiter = opts.rateLimiter ?? memoryRateLimiter();
  const perMinute = opts.rateLimitPerMinute ?? Number(process.env.TM_PUBLIC_API_RATE_LIMIT ?? 120);
  const publisher = opts.publisher === undefined ? (await import("../../runner/queue.js")).queuePublisher : opts.publisher;
  const cancelDeps = opts.cancelDeps ?? await (async () => {
    const { runQueue, operatorQueue } = await import("../../runner/queue.js");
    const { redis } = await import("../../runner/redis.js");
    return {
      setCancelKey: async (runId: string) => { await redis.set(`cancel:run:${runId}`, "1", "EX", 3600); },
      removeQueuedRun: async (runId: string) => { const j = await runQueue.getJob(runId); if (j) await j.remove().catch(() => {}); },
      removeQueuedJob: async (jobId: string) => { const j = await operatorQueue.getJob(jobId); if (j && (await j.getState()) !== "active") await j.remove().catch(() => {}); },
    };
  })();

  app.addHook("onRequest", async (req, reply) => {
    req.tmRequestId = randomUUID();
    reply.header("TestMind-Api-Version", API_VERSION);
    reply.header("X-Request-Id", req.tmRequestId);
    reply.header("Cache-Control", "no-store");
  });

  app.setErrorHandler((err: any, req, reply) => {
    const id = req.tmRequestId ?? "-";
    if (err instanceof ApiError) {
      for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
      return reply.code(err.status).send(errorBody(err.code, err.message, id));
    }
    if (err?.validation || err?.statusCode === 400) return reply.code(400).send(errorBody("invalid_request", "Malformed request", id));
    req.log.error({ err: String(err?.message ?? err).slice(0, 300) }, "[v1] unhandled error");
    return reply.code(500).send(errorBody("internal_error", "Internal error", id));
  });

  const route = <B extends ZodTypeAny | undefined = undefined, Q extends ZodTypeAny | undefined = undefined>(def: RouteDef<B, Q>) => {
    opts.onRoute?.(def.method, def.url);
    app.route({
      method: def.method,
      url: def.url,
      handler: async (req, reply) => {
        const header = String(req.headers.authorization ?? "");
        const p = await authenticateApiKey(header.startsWith("Bearer ") ? header.slice(7) : null);
        if (!p) throw new ApiError(401, "unauthorized", "Missing, invalid, revoked or expired API key");
        if (!hasScope(p, def.scope)) throw new ApiError(403, "insufficient_scope", `This API key's principal lacks scope '${def.scope}'`);
        const ent = await resolveEntitlements(p.orgId);
        // Machine API access is a licensed feature; a revoked/suspended license closes it entirely.
        if (!hasFeature(ent, "api_access")) throw new ApiError(403, "feature_not_entitled", "This organization's license does not include API access");
        if (ent.state === "revoked" || ent.state === "suspended") throw new ApiError(403, "license_inactive", `License ${ent.state}`);
        const rl = await limiter.hit(p.principalId, perMinute, 60);
        if (!rl.ok) throw new ApiError(429, "rate_limited", "Rate limit exceeded", { "Retry-After": String(rl.retryAfterSec) });
        reply.header("X-TestMind-Entitlement", ent.state);
        const parse = (schema: ZodTypeAny | undefined, value: unknown, where: string) => {
          if (!schema) return undefined;
          const r = schema.safeParse(value ?? {});
          if (!r.success) throw new ApiError(400, "invalid_request", `Invalid ${where}: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ").slice(0, 500)}`);
          return r.data;
        };
        req.tmPrincipal = p;
        req.tmEntitlements = ent;
        const result = await def.handler({ req, reply, p, ent, body: parse(def.body, req.body, "body") as any, query: parse(def.query, req.query, "query") as any, params: (req.params ?? {}) as Record<string, string> });
        if (def.mutation) await recordOrgAudit({ orgId: p.orgId, actor: { type: "service", id: p.principalId }, action: `api.${def.method.toLowerCase()} ${def.url}`, targetType: "api_request", targetId: req.tmRequestId, metadata: { params: req.params, status: reply.statusCode, apiKeyId: p.apiKeyId } }).catch(() => {});
        return result;
      },
    });
  };

  /** Runs a work-creating mutation atomically with its idempotency record; publishes after commit. */
  const idempotentWork = async (req: FastifyRequest, reply: FastifyReply, p: ServicePrincipalCtx, run: Parameters<typeof withIdempotency>[3], publish?: (r: { resourceId?: string }) => Promise<void>) => {
    try {
      const r = await withIdempotency(p.principalId, req.headers["idempotency-key"] as string | undefined, requestHash(req.method, req.url, req.body), run);
      if (!r.replayed && publish) await publish(r);
      reply.header("Idempotent-Replayed", String(r.replayed));
      reply.code(r.status);
      return r.body; // sent by Fastify AFTER the route wrapper has written the audit record
    } catch (err: any) {
      if (err?.entitlement) await recordOrgAudit({ orgId: p.orgId, actor: { type: "service", id: p.principalId }, action: "entitlement.blocked", targetType: "api_request", targetId: req.tmRequestId, metadata: { code: err.entitlement.code, message: err.entitlement.message } }).catch(() => {});
      throw err;
    }
  };
  const publishJob = async (r: { resourceId?: string }) => { if (r.resourceId && publisher) await publishOutbox("operator_job", r.resourceId, publisher); };

  const projectOr404 = async (p: ServicePrincipalCtx, id: string, need: Parameters<typeof authorizeProject>[2]) => (await authorizeProject(p, id, need)) ?? (() => { throw notFound(); })();
  const jobOr404 = async (p: ServicePrincipalCtx, id: string, need: Parameters<typeof authorizeProject>[2], opts2: { qe?: boolean } = {}) => {
    const r = await resolveOperatorJob(p, id, need);
    if (!r || (opts2.qe !== undefined && !!qeContextOf(r.job.contextJson) !== opts2.qe)) throw notFound();
    return r;
  };

  // ── Projects ────────────────────────────────────────────────────────────────
  route({
    method: "GET", url: "/projects", scope: "projects:read",
    handler: async ({ p }) => {
      const ids = await grantedProjectIds(p, "read");
      const projects = ids.length ? await prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, createdAt: true }, orderBy: { createdAt: "desc" } }) : [];
      return { projects };
    },
  });
  route({
    method: "GET", url: "/projects/:projectId", scope: "projects:read",
    handler: async ({ p, params }) => {
      const project = await projectOr404(p, params.projectId, "read");
      const suites = await prisma.curatedSuite.findMany({ where: { projectId: project.id }, select: { id: true, name: true } });
      const environments = await prisma.environment.findMany({ where: { projectId: project.id }, select: { id: true, name: true } });
      return { project: { id: project.id, name: project.name }, suites, environments };
    },
  });

  // ── Requirements / knowledge / quality ─────────────────────────────────────
  route({
    method: "POST", url: "/projects/:projectId/requirements", scope: "requirements:write", mutation: "write",
    body: z.object({ text: z.string().trim().min(10).max(20_000) }).strict(),
    handler: async ({ p, params, body, reply }) => {
      const project = await projectOr404(p, params.projectId, "execute");
      const story = await recordUserStory(project.id, body!.text);
      reply.code(201);
      return { requirement: redactForCopilot({ key: (story as any).key, title: (story as any).title ?? null, criteria: (story as any).criteria ?? [] }) };
    },
  });
  route({
    method: "GET", url: "/projects/:projectId/knowledge", scope: "projects:read",
    handler: async ({ p, params }) => {
      const project = await projectOr404(p, params.projectId, "read");
      const k = await getProjectKnowledge(project.id, { limit: 50 });
      return redactForCopilot({ summary: k.summary, pages: Object.values(k.pages).map((pg) => ({ route: pg.routeHint, access: pg.access?.state ?? null, lastSeenAt: pg.lastSeenAt })), apis: Object.values(k.apis).map((a: any) => ({ method: a.method, path: a.path })), recommendations: k.recommendations });
    },
  });
  route({
    method: "GET", url: "/projects/:projectId/coverage", scope: "quality:read",
    handler: async ({ p, params }) => {
      const project = await projectOr404(p, params.projectId, "read");
      const k = await getProjectKnowledge(project.id, { limit: 0 });
      return redactForCopilot({ coverage: k.summary, testInventory: k.testInventory });
    },
  });
  route({
    method: "GET", url: "/projects/:projectId/defects", scope: "quality:read",
    handler: async ({ p, params }) => {
      const project = await projectOr404(p, params.projectId, "read");
      const row = await prisma.project.findUnique({ where: { id: project.id }, select: { applicationModel: true } });
      return redactForCopilot({ defects: Object.values(normalizeApplicationModel(row?.applicationModel).defects ?? {}) });
    },
  });

  // ── Autonomous QE (analysis + generation/execution) ─────────────────────────
  const qeBody = z.object({ inputKind: z.enum(["app_url", "page", "user_story"]), input: z.string().trim().min(1).max(20_000), baseUrl: z.string().url().optional(), environmentId: z.string().optional(), maxPages: z.number().int().min(1).max(50).optional() }).strict();
  for (const [url, planReview] of [["/projects/:projectId/analyses", true], ["/projects/:projectId/qe-runs", false]] as const) {
    route({
      method: "POST", url, scope: planReview ? "analyses:write" : "qe:write", mutation: "work", body: qeBody,
      handler: async ({ req, reply, p, params, body }) => {
        const project = await projectOr404(p, params.projectId, "execute");
        return idempotentWork(req, reply, p, async (tx) => {
          const job = await createQeRunForService(tx, p, project, body as any, { planReview });
          return { status: 202, body: { qeRun: executionView(job) }, resourceType: "operator_job", resourceId: job.id };
        }, publishJob);
      },
    });
  }
  route({
    method: "GET", url: "/qe-runs/:runId", scope: "qe:read",
    handler: async ({ p, params }) => {
      const { job } = await jobOr404(p, params.runId, "read", { qe: true });
      const { buildQeRunDetail } = await import("../../routes/operatorQe.js");
      const full = await prisma.operatorJob.findUniqueOrThrow({ where: { id: job.id }, include: { project: { select: { name: true } } } });
      return redactForCopilot(await buildQeRunDetail(full));
    },
  });
  for (const action of ["cancel", "pause", "resume"] as const) {
    route({
      method: "POST", url: `/qe-runs/:runId/${action}`, scope: "qe:write", mutation: "write",
      handler: async ({ p, params }) => {
        const { job } = await jobOr404(p, params.runId, "execute", { qe: true });
        if (action === "cancel") {
          const started = !!job.startedAt;
          const r = await cancelQeRun(job.id, cancelDeps);
          if (!r.canceled) throw new ApiError(409, "invalid_state", `Cannot cancel a run that is ${job.status}`);
          if (!started) { await cancelDeps.removeQueuedJob(job.id).catch(() => {}); await releaseSource("operator_job", job.id, "canceled before it started"); }
          return { ok: true, status: "canceled" };
        }
        const ok = action === "pause" ? await pauseQeRun(job.id) : await resumeQeRun(job.id);
        if (!ok) throw new ApiError(409, "invalid_state", `Cannot ${action} a run that is ${job.status}`);
        return { ok: true, status: action === "pause" ? "paused" : "running" };
      },
    });
  }

  // ── Suite executions ────────────────────────────────────────────────────────
  route({
    method: "POST", url: "/projects/:projectId/executions", scope: "executions:write", mutation: "work",
    body: z.object({ suiteId: z.string().optional(), baseUrl: z.string().url().optional(), environmentId: z.string().optional(), objective: z.string().max(500).optional() }).strict(),
    handler: async ({ req, reply, p, params, body }) => {
      const project = await projectOr404(p, params.projectId, "execute");
      return idempotentWork(req, reply, p, async (tx) => {
        const job = await createExecution(tx, p, project, body as any);
        return { status: 202, body: { execution: executionView(job) }, resourceType: "operator_job", resourceId: job.id };
      }, publishJob);
    },
  });
  route({
    method: "GET", url: "/executions/:executionId", scope: "executions:read",
    handler: async ({ p, params }) => {
      const { job, project } = await jobOr404(p, params.executionId, "read");
      return { execution: executionView(job, await executionOutcome(job, await runIdsOfJob(job.id, project.id), project.id)) };
    },
  });
  route({
    method: "POST", url: "/executions/:executionId/cancel", scope: "executions:write", mutation: "write",
    handler: async ({ p, params }) => {
      const { job } = await jobOr404(p, params.executionId, "execute");
      const started = !!job.startedAt;
      const r = await cancelQeRun(job.id, cancelDeps);
      if (!r.canceled) throw new ApiError(409, "invalid_state", `Cannot cancel an execution that is ${job.status}`);
      // Cancelled before it started: remove the queued job and give the quota back immediately.
      if (!started) { await cancelDeps.removeQueuedJob(job.id).catch(() => {}); await releaseSource("operator_job", job.id, "canceled before it started"); }
      return { ok: true, status: "canceled", stoppedTestRuns: r.stoppedRunIds };
    },
  });
  route({
    method: "POST", url: "/executions/:executionId/retry", scope: "executions:write", mutation: "work",
    handler: async ({ req, reply, p, params }) => {
      const { job } = await jobOr404(p, params.executionId, "execute");
      if (!["succeeded", "failed", "canceled", "partial", "unverified"].includes(job.status)) throw new ApiError(409, "invalid_state", "Only a finished execution can be retried");
      return idempotentWork(req, reply, p, async (tx) => {
        const next = await retryExecution(tx, p, job);
        return { status: 202, body: { execution: executionView(next) }, resourceType: "operator_job", resourceId: next.id };
      }, publishJob);
    },
  });
  route({
    method: "GET", url: "/executions/:executionId/results", scope: "executions:read",
    query: z.object({ format: z.enum(["json", "junit"]).optional() }),
    handler: async ({ p, params, query, reply }) => {
      const { job, project } = await jobOr404(p, params.executionId, "read");
      const runIds = await runIdsOfJob(job.id, project.id);
      const data = await resultsForRuns(runIds, project.id);
      if (query?.format === "junit") { reply.type("application/xml; charset=utf-8"); return toJUnit(job.id, data as any); }
      return { execution: executionView(job, await executionOutcome(job, runIds, project.id)), ...(data as object) };
    },
  });
  route({
    method: "GET", url: "/executions/:executionId/evidence", scope: "executions:read",
    handler: async ({ p, params }) => {
      const { job, project } = await jobOr404(p, params.executionId, "read");
      return evidenceFor(job.id, await runIdsOfJob(job.id, project.id));
    },
  });
  // Run evidence downloads: project "read" + the separate artifacts:read scope (screenshots and
  // videos cannot be redacted, so they are opt-in per principal). See ./artifacts.ts for the
  // allowlist, redaction and byte limits.
  route({
    method: "GET", url: "/executions/:executionId/artifacts", scope: "artifacts:read",
    handler: async ({ p, params }) => {
      const { job, project } = await jobOr404(p, params.executionId, "read");
      const r = await listRunArtifacts(await runIdsOfJob(job.id, project.id));
      return { ...r, limits: ARTIFACT_LIMITS };
    },
  });
  route({
    method: "GET", url: "/executions/:executionId/artifacts/:artifactId", scope: "artifacts:read",
    handler: async ({ req, reply, p, params }) => {
      const { job, project } = await jobOr404(p, params.executionId, "read");
      let a: Awaited<ReturnType<typeof readRunArtifact>>;
      try { a = await readRunArtifact(project.id, await runIdsOfJob(job.id, project.id), String(params.artifactId)); }
      catch (err: any) {
        if (err instanceof ArtifactTooLarge) throw new ApiError(413, "artifact_too_large", err.message);
        if (err?.code === "ARTIFACT_SECURITY_BLOCKED") throw new ApiError(422, "artifact_blocked", "This artifact cannot be released: a validated, redacted copy is unavailable");
        throw err;
      }
      if (!a) throw notFound();
      await recordOrgAudit({ orgId: p.orgId, actor: { type: "service", id: p.principalId }, action: "api.artifact.download", targetType: "operator_job", targetId: job.id, metadata: { kind: a.kind, bytes: a.data.length, sanitized: a.sanitized, requestId: req.tmRequestId, apiKeyId: p.apiKeyId } }).catch(() => {});
      reply.header("Content-Disposition", `attachment; filename="${a.filename}"`).header("X-Content-Type-Options", "nosniff").header("X-TestMind-Artifact-Kind", a.kind);
      if (a.sanitized) reply.header("X-TestMind-Artifact-Policy", "sanitized");
      if (a.redacted) reply.header("X-TestMind-Artifact-Policy", "redacted");
      reply.type(a.contentType);
      return a.data;
    },
  });
  route({
    method: "GET", url: "/executions/:executionId/events", scope: "executions:read",
    query: z.object({ after: z.string().datetime().optional() }),
    handler: async ({ p, params, query }) => {
      const { job, project } = await jobOr404(p, params.executionId, "read");
      return eventsFor(job.id, project.id, query?.after ? new Date(query.after) : undefined);
    },
  });
  route({
    method: "POST", url: "/executions/:executionId/repairs", scope: "repairs:write", mutation: "work",
    body: z.object({ testResultId: z.string().min(1) }).strict(),
    handler: async ({ req, reply, p, params, body, ent }) => {
      const { job, project } = await jobOr404(p, params.executionId, "repair");
      if (!hasFeature(ent, "self_heal")) throw new ApiError(403, "feature_not_entitled", "This organization's license does not include self-healing");
      // The result must belong to one of THIS execution's runs (indirect ID re-scoped to the job).
      const runIds = await runIdsOfJob(job.id, project.id);
      const result = await prisma.testResult.findFirst({ where: { id: body!.testResultId, runId: { in: runIds } }, select: { id: true, runId: true, testCaseId: true, testCase: { select: { title: true } } } });
      if (!result) throw notFound();
      const key = req.headers["idempotency-key"] as string | undefined;
      const r = await withIdempotency(p.principalId, key, requestHash(req.method, req.url, req.body), async () => {
        const { scheduleSelfHealingForTarget } = await import("../../runner/self-heal.js");
        try {
          const out = await scheduleSelfHealingForTarget({ runId: result.runId, testResultId: result.id, testCaseId: result.testCaseId, testTitle: result.testCase.title, metering: { kind: "root", actor: { type: "service", id: p.principalId }, origin: "repair" } });
          return { status: 202, body: { repair: out } };
        } catch (err: any) {
          if (err?.name === "EntitlementError") throw new ApiError(403, String(err.code).toLowerCase(), err.message);
          throw err;
        }
      });
      reply.header("Idempotent-Replayed", String(r.replayed));
      reply.code(r.status);
      return r.body; // sent by Fastify AFTER the route wrapper has written the audit record
    },
  });

  // ── Webhooks ────────────────────────────────────────────────────────────────
  const webhooksEntitled = (ent: Entitlements) => { if (!hasFeature(ent, "webhooks")) throw new ApiError(403, "feature_not_entitled", "This organization's license does not include webhooks"); };
  const endpointOr404 = async (p: ServicePrincipalCtx, id: string) => (await prisma.webhookEndpoint.findFirst({ where: { id: String(id), orgId: p.orgId, enabled: true } })) ?? (() => { throw notFound(); })();
  route({
    method: "GET", url: "/webhooks", scope: "webhooks:manage",
    handler: async ({ p, ent }) => {
      webhooksEntitled(ent);
      const { endpointView } = await import("../../lib/webhooks/service.js");
      return { webhooks: (await prisma.webhookEndpoint.findMany({ where: { orgId: p.orgId, enabled: true }, orderBy: { createdAt: "desc" } })).map(endpointView) };
    },
  });
  route({
    method: "POST", url: "/webhooks", scope: "webhooks:manage", mutation: "write",
    body: z.object({ url: z.string().url().max(2000), events: z.array(z.string()).max(20).optional() }).strict(),
    handler: async ({ p, ent, body, reply }) => {
      webhooksEntitled(ent);
      const { createEndpoint, WebhookError } = await import("../../lib/webhooks/service.js");
      try {
        const r = await createEndpoint(p, { url: body!.url!, events: body!.events });
        reply.code(201);
        return { webhook: r.endpoint, secret: r.secret, note: "Store this signing secret now; it cannot be shown again." };
      } catch (err: any) {
        if (err instanceof WebhookError) throw new ApiError(err.status, err.code, err.message);
        throw err;
      }
    },
  });
  route({
    method: "DELETE", url: "/webhooks/:webhookId", scope: "webhooks:manage", mutation: "write",
    handler: async ({ p, params }) => {
      const ep = await endpointOr404(p, params.webhookId);
      await prisma.webhookEndpoint.update({ where: { id: ep.id }, data: { enabled: false, disabledAt: new Date() } });
      return { ok: true };
    },
  });
  route({
    method: "POST", url: "/webhooks/:webhookId/test", scope: "webhooks:manage", mutation: "write",
    handler: async ({ p, ent, params, reply }) => {
      webhooksEntitled(ent);
      const ep = await endpointOr404(p, params.webhookId);
      const { queuePing } = await import("../../lib/webhooks/service.js");
      reply.code(202);
      return { queued: true, eventId: await queuePing(ep.id, p.orgId) };
    },
  });
  route({
    method: "GET", url: "/webhooks/:webhookId/deliveries", scope: "webhooks:manage",
    handler: async ({ p, params }) => {
      const ep = await endpointOr404(p, params.webhookId);
      const rows = await prisma.webhookDelivery.findMany({ where: { endpointId: ep.id }, orderBy: { createdAt: "desc" }, take: 100, select: { eventId: true, eventType: true, status: true, attempts: true, lastStatus: true, lastError: true, deliveredAt: true, nextAttemptAt: true, createdAt: true } });
      return { deliveries: rows };
    },
  });

  // ── Licensing ───────────────────────────────────────────────────────────────
  route({
    method: "GET", url: "/entitlements", scope: "entitlements:read",
    handler: async ({ ent }) => ({ edition: ent.edition, state: ent.state, features: ent.features, limits: ent.limits, warnings: ent.warnings }),
  });
  route({
    method: "POST", url: "/licenses/validate", scope: "licenses:validate",
    body: z.object({ token: z.string().min(20).max(20_000), installationId: z.string().max(200).optional() }).strict(),
    handler: async ({ p, body }) => {
      const v = verifyLicense(body!.token, configuredPublicKeys(), { installationId: body!.installationId });
      if (!v.ok) return { valid: false, reason: (v as { reason: string }).reason };
      // A principal may only validate its own organization's licenses.
      if (v.payload.orgId !== p.orgId) throw notFound();
      const lic = await prisma.license.findUnique({ where: { tokenHash: tokenHash(body!.token) }, select: { status: true, expiresAt: true, edition: true } });
      if (!lic) return { valid: false, reason: "unknown_license" };
      return { valid: lic.status === "active", status: lic.status, edition: lic.edition, expiresAt: lic.expiresAt };
    },
  });
}
