// Outbound webhooks: endpoint management, event emission (persisted-state scanner) and delivery.
//
// - Isolation: an endpoint belongs to an org and the service principal that created it. Events are
//   produced only for projects that principal can STILL read (grants + org attachment re-checked
//   at emission time); a disabled principal's endpoints emit nothing.
// - Emission is idempotent: one delivery per (endpoint, eventId), eventId = "evt_<type>_<jobId>".
// - Delivery is at-least-once: a delivery is claimed atomically (pending -> delivering) so concurrent
//   dispatchers cannot double-send; a crashed claim is retried after a lease. Receivers dedupe by id.
// - Targets must be HTTPS public hosts (SSRF guard), re-validated at every delivery (DNS rebinding).
import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { decryptSecret, encryptSecret } from "../crypto.js";
import { validateUrl } from "../safe-fetch.js";
import { grantedProjectIds } from "../authz/scoped-resources.js";
import { recordOrgAudit } from "../org-audit.js";
import type { ServicePrincipalCtx } from "../authz/principal.js";
import { webhookHeaders } from "./signing.js";

export const WEBHOOK_EVENTS = ["execution.started", "execution.succeeded", "execution.failed", "execution.canceled", "execution.partial", "execution.unverified", "webhook.ping"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
const TERMINAL = ["succeeded", "failed", "canceled", "partial", "unverified"];
const MAX_ATTEMPTS = 8;
const LEASE_MS = 5 * 60_000;
export class WebhookError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }

/** Strict by default; an explicit, non-production-only switch allows a local http receiver for tests. */
export async function checkTarget(url: string) {
  const insecure = process.env.TM_WEBHOOK_ALLOW_INSECURE_LOCAL === "1" && process.env.NODE_ENV !== "production";
  try { return await validateUrl(url, insecure ? { allowHttp: true, allowPrivateHosts: true } : {}); }
  catch (err: any) { throw new WebhookError(400, "invalid_webhook_url", `Webhook URL rejected: ${String(err?.message ?? err).slice(0, 200)}`); }
}

export async function createEndpoint(p: ServicePrincipalCtx, input: { url: string; events?: string[] }) {
  const events = [...new Set(input.events ?? [])];
  const bad = events.filter((e) => !(WEBHOOK_EVENTS as readonly string[]).includes(e));
  if (bad.length) throw new WebhookError(400, "invalid_request", `Unknown event type(s): ${bad.join(", ")}`);
  await checkTarget(input.url);
  if ((await prisma.webhookEndpoint.count({ where: { orgId: p.orgId, enabled: true } })) >= 20) throw new WebhookError(409, "limit_reached", "At most 20 active webhook endpoints per organization");
  const secret = `whsec_${randomBytes(32).toString("base64url")}`;
  const ep = await prisma.webhookEndpoint.create({ data: { orgId: p.orgId, principalId: p.principalId, url: input.url, secretEncrypted: encryptSecret(secret), events } });
  await recordOrgAudit({ orgId: p.orgId, actor: { type: "service", id: p.principalId }, action: "webhook.created", targetType: "webhook_endpoint", targetId: ep.id, metadata: { events } });
  return { endpoint: endpointView(ep), secret }; // secret returned exactly once
}

export function endpointView(ep: { id: string; url: string; events: string[]; enabled: boolean; createdAt: Date }) {
  return { id: ep.id, url: ep.url, events: ep.events, enabled: ep.enabled, createdAt: ep.createdAt };
}

export async function emitExecutionEvents(opts: { now?: Date; lookbackMs?: number } = {}) {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.lookbackMs ?? 7 * 86_400_000));
  const endpoints = await prisma.webhookEndpoint.findMany({ where: { enabled: true } });
  let created = 0;
  for (const ep of endpoints) {
    const sp = await prisma.servicePrincipal.findUnique({ where: { id: ep.principalId }, select: { id: true, orgId: true, scopes: true, name: true, disabledAt: true } });
    if (!sp || sp.disabledAt || sp.orgId !== ep.orgId) continue;
    const projectIds = await grantedProjectIds({ kind: "service", principalId: sp.id, orgId: sp.orgId, scopes: sp.scopes, apiKeyId: "-", name: sp.name }, "read");
    if (!projectIds.length) continue;
    const from = ep.createdAt > since ? ep.createdAt : since;
    const jobs = await prisma.operatorJob.findMany({
      where: { projectId: { in: projectIds }, OR: [{ startedAt: { gte: from } }, { finishedAt: { gte: from } }] },
      select: { id: true, projectId: true, type: true, status: true, objective: true, error: true, createdAt: true, startedAt: true, finishedAt: true, contextJson: true, actorType: true },
      take: 500, orderBy: { createdAt: "desc" },
    });
    const rows: Prisma.WebhookDeliveryCreateManyInput[] = [];
    const want = (t: string) => !ep.events.length || ep.events.includes(t);
    for (const j of jobs) {
      const { executionView, executionOutcome } = await import("../../public-api/v1/services.js");
      const data = { execution: executionView(j) };
      if (j.startedAt && j.startedAt >= from && want("execution.started")) rows.push(delivery(ep.id, "execution.started", j.id, j.startedAt, data));
      // A finished "blocked" QE run (needs human action) is terminal too.
      if (j.finishedAt && j.finishedAt >= from && (TERMINAL.includes(j.status) || j.status === "blocked") && want(`execution.${j.status}`)) {
        // Terminal events carry the test outcome, so "execution.succeeded" is never read as "tests passed".
        const { runIdsOfJob } = await import("../authz/scoped-resources.js");
        const outcome = await executionOutcome(j, await runIdsOfJob(j.id, j.projectId), j.projectId);
        rows.push(delivery(ep.id, `execution.${j.status}`, j.id, j.finishedAt, { execution: executionView(j, outcome) }));
      }
    }
    if (rows.length) created += (await prisma.webhookDelivery.createMany({ data: rows, skipDuplicates: true })).count;
  }
  return { created };
}

function delivery(endpointId: string, type: string, subjectId: string, at: Date, data: unknown): Prisma.WebhookDeliveryCreateManyInput {
  const eventId = `evt_${type}_${subjectId}`;
  return { endpointId, eventId, eventType: type, payloadJson: { id: eventId, type, createdAt: at.toISOString(), apiVersion: "2026-12-01", data } as Prisma.InputJsonValue };
}

export async function queuePing(endpointId: string, orgId: string) {
  const ep = await prisma.webhookEndpoint.findFirst({ where: { id: endpointId, orgId, enabled: true } });
  if (!ep) return null;
  const id = `ping_${randomBytes(8).toString("hex")}`;
  await prisma.webhookDelivery.create({ data: { endpointId: ep.id, eventId: id, eventType: "webhook.ping", payloadJson: { id, type: "webhook.ping", createdAt: new Date().toISOString(), apiVersion: "2026-12-01", data: {} } } });
  return id;
}

/** Delivers due webhooks. Safe to run concurrently (atomic claims). */
export async function deliverDue(opts: { fetch?: typeof fetch; now?: Date; limit?: number; timeoutMs?: number } = {}) {
  const now = opts.now ?? new Date();
  const doFetch = opts.fetch ?? globalThis.fetch;
  // Crashed claims become due again (at-least-once).
  await prisma.webhookDelivery.updateMany({ where: { status: "delivering", updatedAt: { lt: new Date(now.getTime() - LEASE_MS) } }, data: { status: "pending" } });
  const due = await prisma.webhookDelivery.findMany({ where: { status: "pending", nextAttemptAt: { lte: now } }, orderBy: { nextAttemptAt: "asc" }, take: opts.limit ?? 100, include: { endpoint: true } });
  const report = { delivered: 0, failed: 0, dead: 0, skipped: 0 };
  for (const d of due) {
    const claim = await prisma.webhookDelivery.updateMany({ where: { id: d.id, status: "pending" }, data: { status: "delivering", attempts: { increment: 1 } } });
    if (!claim.count) { report.skipped++; continue; }
    const attempt = d.attempts + 1;
    let status: number | null = null, error: string | null = null;
    try {
      if (!d.endpoint.enabled) throw new Error("endpoint disabled");
      await checkTarget(d.endpoint.url); // re-validated at delivery time
      const body = JSON.stringify(d.payloadJson);
      const ts = Math.floor(now.getTime() / 1000);
      const res = await doFetch(d.endpoint.url, { method: "POST", headers: webhookHeaders(decryptSecret(d.endpoint.secretEncrypted), d.eventId, ts, body), body, redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
      status = res.status;
      if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
    } catch (err: any) {
      error = String(err?.message ?? err).slice(0, 300);
    }
    if (!error) {
      await prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: "delivered", lastStatus: status, lastError: null, deliveredAt: now } });
      report.delivered++;
    } else if (attempt >= MAX_ATTEMPTS || error === "endpoint disabled") {
      await prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: "dead", lastStatus: status, lastError: error } });
      report.dead++;
    } else {
      const backoff = Math.min(6 * 3_600_000, 30_000 * 2 ** (attempt - 1));
      await prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: "pending", lastStatus: status, lastError: error, nextAttemptAt: new Date(now.getTime() + backoff) } });
      report.failed++;
    }
  }
  return report;
}
