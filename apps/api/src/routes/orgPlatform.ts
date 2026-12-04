// Organization platform administration (Clerk-authenticated humans, org owner/admin only):
// entitlements/license view, service principals, project grants, API keys, usage, audit.
// License issuance is NOT here - it is a TestMind operator action (scripts/license-admin.ts).
import type { FastifyInstance } from "fastify";
import { getAuth } from "@clerk/fastify";
import { z } from "zod";
import { prisma } from "../prisma.js";
import { resolveEntitlements } from "../lib/licensing/entitlements.js";
import { periodStart } from "../lib/licensing/admission.js";
import { AdminError, createServicePrincipal, disableServicePrincipal, grantProject, issueApiKey, revokeApiKey, revokeGrant } from "../lib/licensing/admin.js";
import { PROJECT_PERMISSIONS, SCOPES } from "../lib/authz/principal.js";

async function requireOrgAdmin(req: any, reply: any) {
  const { userId } = getAuth(req);
  if (!userId) { reply.code(401).send({ error: "Unauthorized" }); return null; }
  const org = await prisma.organization.findUnique({ where: { slug: req.params.slug }, select: { id: true, slug: true } });
  const role = org ? (await prisma.organizationMember.findUnique({ where: { orgId_userId: { orgId: org.id, userId } }, select: { role: true } }))?.role : null;
  // Non-members and non-admins get the same 404: org existence is not disclosed.
  if (!org || (role !== "owner" && role !== "admin")) { reply.code(404).send({ error: "Organization not found" }); return null; }
  return { org, userId, actor: { type: "user" as const, id: userId } };
}

function sendAdminError(reply: any, err: unknown) {
  if (err instanceof AdminError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

export default async function orgPlatformRoutes(app: FastifyInstance) {
  app.get<{ Params: { slug: string } }>("/orgs/:slug/license", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const [ent, license] = await Promise.all([
      resolveEntitlements(ctx.org.id),
      prisma.license.findFirst({ where: { orgId: ctx.org.id }, orderBy: { createdAt: "desc" }, select: { id: true, edition: true, status: true, seats: true, startsAt: true, expiresAt: true, graceDays: true, revokedAt: true, revokeReason: true } }),
    ]);
    const usage = await prisma.usageCounter.findMany({ where: { orgId: ctx.org.id, periodStart: periodStart() }, select: { metric: true, reserved: true, committed: true } });
    const seatsUsed = await prisma.organizationMember.count({ where: { orgId: ctx.org.id } });
    return reply.send({ entitlements: ent, license, usage, seatsUsed });
  });

  app.get<{ Params: { slug: string } }>("/orgs/:slug/service-principals", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const principals = await prisma.servicePrincipal.findMany({
      where: { orgId: ctx.org.id }, orderBy: { createdAt: "desc" },
      select: { id: true, name: true, scopes: true, disabledAt: true, createdAt: true, grants: { select: { projectId: true, permissions: true } }, apiKeys: { select: { id: true, prefix: true, createdAt: true, expiresAt: true, revokedAt: true, lastUsedAt: true } } },
    });
    return reply.send({ principals }); // never includes key secrets or hashes
  });

  app.post<{ Params: { slug: string } }>("/orgs/:slug/service-principals", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const body = z.object({ name: z.string().trim().min(1).max(120), scopes: z.array(z.enum(SCOPES)).min(1) }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try { return reply.code(201).send({ principal: await createServicePrincipal({ orgId: ctx.org.id, name: body.data.name!, scopes: body.data.scopes!, actor: ctx.actor }) }); } catch (e) { return sendAdminError(reply, e); }
  });

  app.post<{ Params: { slug: string; id: string } }>("/orgs/:slug/service-principals/:id/grants", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const body = z.object({ projectId: z.string().min(1), permissions: z.array(z.enum(PROJECT_PERMISSIONS)).min(1) }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const sp = await prisma.servicePrincipal.findFirst({ where: { id: req.params.id, orgId: ctx.org.id }, select: { id: true } });
    if (!sp) return reply.code(404).send({ error: "Service principal not found" });
    try { return reply.code(201).send({ grant: await grantProject({ principalId: sp.id, projectId: body.data.projectId!, permissions: body.data.permissions!, actor: ctx.actor }) }); } catch (e) { return sendAdminError(reply, e); }
  });

  app.delete<{ Params: { slug: string; id: string; projectId: string } }>("/orgs/:slug/service-principals/:id/grants/:projectId", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const ok = await revokeGrant({ principalId: req.params.id, projectId: req.params.projectId, orgId: ctx.org.id, actor: ctx.actor });
    return ok ? reply.code(204).send() : reply.code(404).send({ error: "Grant not found" });
  });

  app.post<{ Params: { slug: string; id: string } }>("/orgs/:slug/service-principals/:id/keys", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const body = z.object({ expiresInDays: z.number().int().min(1).max(730).optional() }).strict().safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    try {
      const key = await issueApiKey({ principalId: req.params.id, orgId: ctx.org.id, actor: ctx.actor, expiresInDays: body.data.expiresInDays });
      reply.header("Cache-Control", "no-store");
      return reply.code(201).send({ key: { id: key.id, prefix: key.prefix, expiresAt: key.expiresAt }, token: key.token, note: "Store this token now; it cannot be shown again." });
    } catch (e) { return sendAdminError(reply, e); }
  });

  app.delete<{ Params: { slug: string; keyId: string } }>("/orgs/:slug/api-keys/:keyId", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    return (await revokeApiKey({ keyId: req.params.keyId, orgId: ctx.org.id, actor: ctx.actor })) ? reply.code(204).send() : reply.code(404).send({ error: "API key not found" });
  });

  app.post<{ Params: { slug: string; id: string } }>("/orgs/:slug/service-principals/:id/disable", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    return (await disableServicePrincipal({ principalId: req.params.id, orgId: ctx.org.id, actor: ctx.actor })) ? reply.send({ ok: true }) : reply.code(404).send({ error: "Service principal not found" });
  });

  app.get<{ Params: { slug: string }; Querystring: { limit?: string } }>("/orgs/:slug/audit", async (req, reply) => {
    const ctx = await requireOrgAdmin(req, reply); if (!ctx) return;
    const take = Math.max(1, Math.min(Number(req.query.limit) || 100, 500));
    return reply.send({ events: await prisma.orgAuditEvent.findMany({ where: { orgId: ctx.org.id }, orderBy: { createdAt: "desc" }, take }) });
  });
}
