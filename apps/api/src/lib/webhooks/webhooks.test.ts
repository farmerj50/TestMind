// Signed, replay-protected webhooks end to end: /v1 endpoint management -> event emission from
// persisted execution state -> signed delivery to a REAL local HTTP receiver that verifies with the
// SDK helper. Plus isolation, license gating, retries/dead-lettering and concurrent dispatchers.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import Fastify, { type FastifyInstance } from "fastify";

process.env.TM_API_KEY_PEPPER ??= "test-pepper-0123456789abcdef";
process.env.TM_WEBHOOK_ALLOW_INSECURE_LOCAL = "1";
const { prisma } = await import("../../prisma.js");
const { default: publicApiV1 } = await import("../../public-api/v1/plugin.js");
const { memoryRateLimiter } = await import("../../public-api/v1/http.js");
const { generateDevKeyPair } = await import("../licensing/token.js");
const { issueLicense, createServicePrincipal, grantProject, issueApiKey, revokeGrant } = await import("../licensing/admin.js");
const { emitExecutionEvents, deliverDue, checkTarget } = await import("./service.js");
// The SDK lives outside apps/api's rootDir: load it by URL so the API build never compiles it.
const sdkWebhooks = new URL("../../../../../packages/sdk/src/webhooks.ts", import.meta.url).href;
type SdkWebhooks = {
  verifyWebhook(i: { secret: string; headers: Record<string, any>; body: string; dedupe?: { checkAndRecord(id: string): boolean } }): { ok: boolean; reason?: string; event?: any };
  InMemoryDedupe: new () => { checkAndRecord(id: string): boolean };
};
const { verifyWebhook, InMemoryDedupe } = (await import(sdkWebhooks)) as SdkWebhooks;

const PID = process.pid;
const OWNER = `wh-owner-${PID}`;
const F: Record<string, any> = {};
const received: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
let failWith = 0; // receiver returns this status when non-zero
let app: FastifyInstance, receiver: http.Server, receiverUrl = "";
const actor = { type: "system" as const, id: "test" };

before(async () => {
  receiver = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { received.push({ headers: req.headers, body }); res.statusCode = failWith || 204; res.end(); });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as any).port}/hooks`;

  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  const keys = generateDevKeyPair();
  const org = async (name: string, edition: "team" | "developer") => {
    const o = await prisma.organization.create({ data: { name, slug: `wh-${name}-${PID}`, ownerId: OWNER } });
    await issueLicense({ orgId: o.id, edition, expiresAt: new Date(Date.now() + 30 * 86_400_000), signingKeyPem: keys.privateKeyPem, kid: "k1", actor });
    return o.id;
  };
  F.orgA = await org("a", "team"); F.orgB = await org("b", "team"); F.orgDev = await org("dev", "developer");
  F.A1 = (await prisma.project.create({ data: { name: "A1", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: F.orgA } })).id;
  F.B1 = (await prisma.project.create({ data: { name: "B1", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: F.orgB } })).id;
  F.D1 = (await prisma.project.create({ data: { name: "D1", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: F.orgDev } })).id;
  const principal = async (orgId: string, project: string) => {
    const sp = await createServicePrincipal({ orgId, name: "hooks", scopes: ["webhooks:manage", "executions:read"], actor });
    await grantProject({ principalId: sp.id, projectId: project, permissions: ["read"], actor });
    return { id: sp.id, token: (await issueApiKey({ principalId: sp.id, orgId, actor })).token };
  };
  F.pA = await principal(F.orgA, F.A1); F.pB = await principal(F.orgB, F.B1); F.pDev = await principal(F.orgDev, F.D1);
  app = Fastify();
  await app.register(publicApiV1, { prefix: "/v1", rateLimiter: memoryRateLimiter(), publisher: null, cancelDeps: { setCancelKey: async () => {}, removeQueuedRun: async () => {}, removeQueuedJob: async () => {} } } as any);
  await app.ready();
});

after(async () => {
  await app?.close();
  await new Promise((r) => receiver.close(r));
  const orgs = [F.orgA, F.orgB, F.orgDev];
  await prisma.operatorJob.deleteMany({ where: { projectId: { in: [F.A1, F.B1, F.D1] } } });
  await prisma.project.deleteMany({ where: { id: { in: [F.A1, F.B1, F.D1] } } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: { in: orgs } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } }); // cascades endpoints, deliveries, principals, licenses
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
});

const call = (token: string, method: string, url: string, payload?: unknown) => app.inject({ method: method as any, url: `/v1${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload: payload as any } : {}) });
const finishedJob = (projectId: string, status: string) => prisma.operatorJob.create({ data: { projectId, type: "qa", status: status as any, requestedBy: OWNER, startedAt: new Date(), finishedAt: new Date(), contextJson: {} } });

test("URL policy: production default refuses http and private hosts", async () => {
  const saved = process.env.TM_WEBHOOK_ALLOW_INSECURE_LOCAL;
  delete process.env.TM_WEBHOOK_ALLOW_INSECURE_LOCAL;
  try {
    await assert.rejects(checkTarget("http://127.0.0.1:9/x"), /rejected/);
    await assert.rejects(checkTarget("https://169.254.169.254/latest/meta-data"), /rejected/);
  } finally { process.env.TM_WEBHOOK_ALLOW_INSECURE_LOCAL = saved; }
});

test("license and scope gating; the secret is returned once and never listed", async () => {
  assert.equal((await call(F.pDev.token, "POST", "/webhooks", { url: receiverUrl })).json().error.code, "feature_not_entitled", "developer edition has no webhooks");
  const created = await call(F.pA.token, "POST", "/webhooks", { url: receiverUrl, events: ["execution.succeeded", "execution.failed", "webhook.ping"] });
  assert.equal(created.statusCode, 201, created.body);
  F.secretA = created.json().secret;
  F.hookA = created.json().webhook.id;
  assert.match(F.secretA, /^whsec_/);
  const list = await call(F.pA.token, "GET", "/webhooks");
  assert.equal(list.json().webhooks.length, 1);
  assert.ok(!list.body.includes(F.secretA));
  assert.equal((await call(F.pA.token, "POST", "/webhooks", { url: receiverUrl, events: ["bogus.event"] })).statusCode, 400);
  const b = await call(F.pB.token, "POST", "/webhooks", { url: receiverUrl });
  F.secretB = b.json().secret;
  assert.equal((await call(F.pB.token, "GET", `/webhooks/${F.hookA}/deliveries`)).statusCode, 404, "another org cannot see A's endpoint");
});

test("events are emitted for the endpoint's own granted projects only, signed, and verifiable by the SDK", async () => {
  received.length = 0;
  const jobA = await finishedJob(F.A1, "succeeded");
  await finishedJob(F.B1, "failed"); // org B's endpoint subscribes to everything
  await finishedJob(F.D1, "succeeded"); // no endpoint
  const e1 = await emitExecutionEvents();
  assert.ok(e1.created >= 2);
  assert.equal((await emitExecutionEvents()).created, 0, "emission is idempotent");
  const d = await deliverDue();
  assert.ok(d.delivered >= 2, JSON.stringify(d));
  const dedupe = new InMemoryDedupe();
  const forA = received.map((r) => ({ r, v: verifyWebhook({ secret: F.secretA, headers: r.headers as any, body: r.body, dedupe }) })).filter((x) => x.v.ok);
  assert.equal(forA.length, 1, "exactly A's single subscribed event verifies with A's secret");
  const ev = (forA[0].v as any).event;
  assert.equal(ev.type, "execution.succeeded");
  assert.equal(ev.data.execution.id, jobA.id);
  assert.ok(!received.some((r) => r.body.includes(F.D1)), "no events for a project with no endpoint");
  assert.ok(!received.some((r) => verifyWebhook({ secret: F.secretB, headers: r.headers as any, body: r.body }).ok && r.body.includes(F.A1)), "B never receives A's project events");
  // Replay: re-sending the exact same delivery is rejected by the receiver's dedupe.
  assert.deepEqual(verifyWebhook({ secret: F.secretA, headers: forA[0].r.headers as any, body: forA[0].r.body, dedupe }), { ok: false, reason: "replayed" });
});

test("a revoked grant stops future events", async () => {
  await revokeGrant({ principalId: F.pA.id, projectId: F.A1, orgId: F.orgA, actor });
  await finishedJob(F.A1, "failed");
  assert.equal((await emitExecutionEvents()).created, 0);
  await grantProject({ principalId: F.pA.id, projectId: F.A1, permissions: ["read"], actor });
});

test("failed deliveries retry with backoff and are dead-lettered; concurrent dispatchers deliver once", async () => {
  received.length = 0;
  failWith = 500;
  const ping = await call(F.pA.token, "POST", `/webhooks/${F.hookA}/test`);
  assert.equal(ping.statusCode, 202);
  let now = new Date();
  for (let i = 0; i < 8; i++) { await deliverDue({ now }); now = new Date(now.getTime() + 7 * 3_600_000); }
  const dead = await prisma.webhookDelivery.findFirst({ where: { eventId: ping.json().eventId } });
  assert.equal(dead!.status, "dead");
  assert.equal(dead!.attempts, 8);
  assert.equal(dead!.lastStatus, 500);
  assert.equal(received.length, 8, "each attempt actually hit the receiver");

  failWith = 0;
  received.length = 0;
  const ping2 = (await call(F.pA.token, "POST", `/webhooks/${F.hookA}/test`)).json().eventId;
  await Promise.all([deliverDue(), deliverDue(), deliverDue()]);
  assert.equal(received.filter((r) => r.headers["testmind-webhook-id"] === ping2).length, 1, "atomic claim: one delivery");
  assert.equal((await prisma.webhookDelivery.findFirst({ where: { eventId: ping2 } }))!.status, "delivered");
  const deliveries = (await call(F.pA.token, "GET", `/webhooks/${F.hookA}/deliveries`)).json().deliveries;
  assert.ok(deliveries.some((x: any) => x.status === "dead") && deliveries.some((x: any) => x.status === "delivered"));
});

test("deleting an endpoint stops delivery", async () => {
  assert.equal((await call(F.pA.token, "DELETE", `/webhooks/${F.hookA}`)).statusCode, 200);
  assert.equal((await call(F.pA.token, "GET", "/webhooks")).json().webhooks.length, 0);
  assert.equal((await call(F.pA.token, "POST", `/webhooks/${F.hookA}/test`)).statusCode, 404);
});
