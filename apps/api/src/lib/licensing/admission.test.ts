// Metering ledger, quota integrity, outbox crash recovery and reconciliation (local DB).
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../prisma.js";
import { admitAndPublish, admitInTx, periodStart, type Publisher, type PublishSpec } from "./admission.js";
import { reconcileUsage, recomputeCounters } from "./reconcile.js";
import { EntitlementError } from "./mode.js";
import { generateDevKeyPair } from "./token.js";
import { issueLicense, setLicenseStatus } from "./admin.js";
import { admitSeat } from "./seats.js";

const OWNER = `adm-owner-${process.pid}`;
const KEYS = generateDevKeyPair();
const DAY = 86_400_000;
const f: { org?: string; project?: string; userProject?: string; licenseId?: string } = {};

function fakePublisher(opts: { fail?: boolean } = {}) {
  const published: PublishSpec[] = [];
  const pub: Publisher & { published: PublishSpec[] } = {
    published,
    async publish(spec) { if (opts.fail) throw new Error("redis down"); published.push(spec); },
    async exists(spec) { return published.some((p) => (p.opts as any).jobId === (spec.opts as any).jobId); },
  };
  return pub;
}
const runSpec = (id: string): PublishSpec => ({ queue: "test-runs", name: "execute", data: { runId: id }, opts: { jobId: id } });
const newRun = async (projectId = f.project!, status: "queued" | "running" = "queued") => (await prisma.testRun.create({ data: { projectId, status } })).id;
const root = { kind: "root" as const, actor: { type: "user" as const, id: OWNER }, origin: "manual" as const };
const counter = async (metric = "executions") => prisma.usageCounter.findUnique({ where: { orgId_metric_periodStart: { orgId: f.org!, metric, periodStart: periodStart() } } });

before(async () => {
  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  f.org = (await prisma.organization.create({ data: { name: "Metering", slug: `metering-${process.pid}`, ownerId: OWNER } })).id;
  f.project = (await prisma.project.create({ data: { name: "Org project", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: f.org } })).id;
  f.userProject = (await prisma.project.create({ data: { name: "User-owned", repoUrl: "https://u.example.test", ownerId: OWNER } })).id;
  // Developer edition, overridden to 5 executions / 2 AI jobs per month for the tests.
  f.licenseId = (await issueLicense({ orgId: f.org, edition: "developer", seats: 2, expiresAt: new Date(Date.now() + 30 * DAY), entitlements: { limits: { monthlyExecutions: 5, monthlyAiJobs: 2 } }, signingKeyPem: KEYS.privateKeyPem, kid: "k1", actor: { type: "system", id: "test" } })).license.id;
});
beforeEach(async () => {
  await prisma.usageReservation.deleteMany({ where: { orgId: f.org } });
  await prisma.usageCounter.deleteMany({ where: { orgId: f.org } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: f.org, action: { not: { startsWith: "license." } } } });
  await prisma.testRun.deleteMany({ where: { projectId: { in: [f.project!, f.userProject!] } } });
  await prisma.organizationMember.deleteMany({ where: { orgId: f.org } });
});
after(async () => {
  await prisma.usageReservation.deleteMany({ where: { orgId: f.org } });
  await prisma.usageCounter.deleteMany({ where: { orgId: f.org } });
  await prisma.testRun.deleteMany({ where: { projectId: { in: [f.project!, f.userProject!] } } });
  await prisma.organizationMember.deleteMany({ where: { orgId: f.org } });
  await prisma.project.deleteMany({ where: { id: { in: [f.project!, f.userProject!] } } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: f.org } });
  await prisma.license.deleteMany({ where: { orgId: f.org } });
  await prisma.organization.deleteMany({ where: { id: f.org } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
});

test("20 concurrent admissions against a limit of 5 admit exactly 5 (enforce) and never over-issue", async () => {
  const ids = await Promise.all(Array.from({ length: 20 }, () => newRun()));
  const pub = fakePublisher();
  const results = await Promise.allSettled(ids.map((id) => admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, pub, { modeOverride: "enforce" })));
  const ok = results.filter((r) => r.status === "fulfilled").length;
  const blocked = results.filter((r) => r.status === "rejected" && (r as PromiseRejectedResult).reason instanceof EntitlementError).length;
  const other = results.filter((r) => r.status === "rejected" && !((r as PromiseRejectedResult).reason instanceof EntitlementError)).map((r) => String((r as PromiseRejectedResult).reason?.message ?? (r as PromiseRejectedResult).reason).slice(0, 400));
  assert.deepEqual(other, [], "no admission may fail for any reason other than an entitlement decision");
  assert.equal(ok, 5);
  assert.equal(blocked, 15);
  assert.equal(pub.published.length, 5, "blocked work is never published");
  const c = await counter();
  assert.equal(c!.reserved + c!.committed, 5);
  assert.equal(await prisma.testRun.count({ where: { id: { in: ids }, status: "failed", error: { startsWith: "[ENTITLEMENT_LIMIT]" } } }), 15, "blocked rows are marked, not deleted");
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "entitlement.blocked" } }), 15);
});

test("observe mode never blocks: over-limit work runs and is recorded as over_limit_observed", async () => {
  const ids = await Promise.all(Array.from({ length: 7 }, () => newRun()));
  const pub = fakePublisher();
  for (const id of ids) await admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, pub, { modeOverride: "observe" });
  assert.equal(pub.published.length, 7);
  assert.equal(await prisma.usageReservation.count({ where: { orgId: f.org, decision: "over_limit_observed" } }), 2);
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "entitlement.over_limit_observed" } }), 2);
});

test("duplicate submissions and BullMQ retries count once; a missing attribution throws", async () => {
  const id = await newRun();
  const pub = fakePublisher();
  for (let i = 0; i < 3; i++) await admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, pub, { modeOverride: "enforce" });
  assert.equal(await prisma.usageReservation.count({ where: { orgId: f.org, sourceId: id } }), 1);
  const c = await counter();
  assert.equal(c!.reserved, 1);
  await assert.rejects(admitAndPublish({ sourceType: "test_run", sourceId: id, metering: undefined as any }, pub), /explicit metering attribution is required/);
});

test("a queue publication failure releases the reservation (compensation)", async () => {
  const id = await newRun();
  await assert.rejects(admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, fakePublisher({ fail: true }), { modeOverride: "enforce" }), /redis down/);
  const r = await prisma.usageReservation.findFirst({ where: { sourceId: id } });
  assert.equal(r!.status, "released");
  assert.equal((await counter())!.reserved, 0);
});

test("explicit attribution: valid children never consume quota; invalid child claims and resumes without admission are counted with an anomaly audit", async () => {
  const pub = fakePublisher();
  const parent = await newRun();
  await admitAndPublish({ sourceType: "test_run", sourceId: parent, metering: root, publish: runSpec(parent) }, pub, { modeOverride: "enforce" });
  const child = await newRun();
  await admitAndPublish({ sourceType: "test_run", sourceId: child, metering: { kind: "child", rootType: "test_run", rootId: parent }, publish: runSpec(child) }, pub, { modeOverride: "enforce" });
  assert.equal((await counter())!.reserved, 1, "child did not consume");
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: child } }))!.decision, "child");

  const liar = await newRun();
  await admitAndPublish({ sourceType: "test_run", sourceId: liar, metering: { kind: "child", rootType: "test_run", rootId: "does-not-exist" }, publish: runSpec(liar) }, pub, { modeOverride: "enforce" });
  assert.equal((await counter())!.reserved, 2, "invalid child claim is counted (fail closed toward counting)");
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "metering.attribution_anomaly" } }), 1);

  // A child claim pointing at ANOTHER project's root is also rejected.
  const other = await prisma.project.create({ data: { name: "other", repoUrl: "https://o.example.test", ownerId: OWNER, orgId: f.org } });
  const foreignRoot = await newRun(other.id);
  await admitAndPublish({ sourceType: "test_run", sourceId: foreignRoot, metering: root, publish: runSpec(foreignRoot) }, pub, { modeOverride: "enforce" });
  const crossChild = await newRun();
  await admitAndPublish({ sourceType: "test_run", sourceId: crossChild, metering: { kind: "child", rootType: "test_run", rootId: foreignRoot }, publish: runSpec(crossChild) }, pub, { modeOverride: "enforce" });
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: crossChild } }))!.units, 1);

  // Resume of admitted work re-publishes without counting.
  const before = (await counter())!.reserved;
  await admitAndPublish({ sourceType: "test_run", sourceId: parent, metering: { kind: "resume" }, publish: runSpec(parent) }, pub, { modeOverride: "enforce" });
  assert.equal((await counter())!.reserved, before);
  await prisma.usageReservation.deleteMany({ where: { projectId: other.id } });
  await prisma.testRun.deleteMany({ where: { projectId: other.id } });
  await prisma.project.delete({ where: { id: other.id } });
});

test("children and resumes are never blocked mid-flight even at the limit", async () => {
  const pub = fakePublisher();
  const roots = await Promise.all(Array.from({ length: 5 }, () => newRun()));
  for (const id of roots) await admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, pub, { modeOverride: "enforce" });
  const child = await newRun();
  await admitAndPublish({ sourceType: "test_run", sourceId: child, metering: { kind: "child", rootType: "test_run", rootId: roots[0] }, publish: runSpec(child) }, pub, { modeOverride: "enforce" });
  assert.ok(pub.published.some((s) => (s.opts as any).jobId === child));
});

test("user-owned projects are never metered (published unchanged); mode off records nothing", async () => {
  const pub = fakePublisher();
  const u = await newRun(f.userProject);
  const r = await admitAndPublish({ sourceType: "test_run", sourceId: u, metering: root, publish: runSpec(u) }, pub, { modeOverride: "enforce" });
  assert.equal(r.metered, false);
  assert.equal(pub.published.length, 1);
  const o = await newRun();
  await admitAndPublish({ sourceType: "test_run", sourceId: o, metering: root, publish: runSpec(o) }, pub, { modeOverride: "off" });
  assert.equal(await prisma.usageReservation.count({ where: { sourceId: { in: [u, o] } } }), 0);
});

test("service-principal root work is enforced and metered even when the human rollout mode is off", async () => {
  const id = await newRun();
  const serviceRoot = { kind: "root" as const, actor: { type: "service" as const, id: "service-fixture" }, origin: "api" as const };
  const r = await admitAndPublish({ sourceType: "test_run", sourceId: id, metering: serviceRoot, publish: runSpec(id) }, fakePublisher(), { modeOverride: "off" });
  assert.deepEqual([r.metered, r.mode, r.decision], [true, "enforce", "allowed"]);
  const reservation = await prisma.usageReservation.findFirst({ where: { sourceId: id } });
  assert.deepEqual([reservation?.actorType, reservation?.actorId, reservation?.units], ["service", "service-fixture", 1]);
  assert.equal((await counter())!.reserved, 1);
});

test("license state gates new root work in enforce mode only", async () => {
  await setLicenseStatus({ licenseId: f.licenseId!, status: "suspended", actor: { type: "system", id: "test" } });
  try {
    const id = await newRun();
    await assert.rejects(admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, fakePublisher(), { modeOverride: "enforce" }), (e: any) => e.code === "LICENSE_INACTIVE");
    const id2 = await newRun();
    await admitAndPublish({ sourceType: "test_run", sourceId: id2, metering: root, publish: runSpec(id2) }, fakePublisher(), { modeOverride: "observe" });
  } finally {
    await setLicenseStatus({ licenseId: f.licenseId!, status: "active", actor: { type: "system", id: "test" } });
  }
});

test("crash between commit and publish: reconcile republishes exactly once; terminal sources are released; orphans are reported, not run", async () => {
  // Simulated crash: the admission transaction committed (reservation pending) but publish never ran.
  const id = await newRun();
  await prisma.$transaction((tx) => admitInTx(tx, { sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, { modeOverride: "enforce" }));
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: id } }))!.publishState, "pending");
  const pub = fakePublisher();
  const later = new Date(Date.now() + 5 * 60_000);
  const r1 = await reconcileUsage({ publisher: pub, now: later, orgId: f.org });
  assert.deepEqual(r1.republished, [`test_run:${id}`]);
  const r2 = await reconcileUsage({ publisher: pub, now: later, orgId: f.org });
  assert.deepEqual(r2.republished, [], "republished exactly once");
  assert.equal(pub.published.length, 1);

  // Pending entry whose source already finished -> released, not run.
  const done = await newRun();
  await prisma.$transaction((tx) => admitInTx(tx, { sourceType: "test_run", sourceId: done, metering: root, publish: runSpec(done) }, { modeOverride: "enforce" }));
  await prisma.testRun.update({ where: { id: done }, data: { status: "failed" } });
  const r3 = await reconcileUsage({ publisher: pub, now: later, orgId: f.org });
  assert.ok(r3.abandoned.includes(`test_run:${done}`));
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: done } }))!.status, "released");

  // Orphan: queued org work that never reached admission.
  const orphan = await prisma.testRun.create({ data: { projectId: f.project!, status: "queued", createdAt: new Date(Date.now() - 20 * 60_000) } });
  const r4 = await reconcileUsage({ publisher: pub, now: new Date(), orgId: f.org });
  assert.ok(r4.orphans.some((o) => o.sourceId === orphan.id));
  assert.ok(!pub.published.some((s) => (s.opts as any).jobId === orphan.id), "orphans are never executed by reconciliation");
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "metering.orphan_source", targetId: orphan.id } }), 1);
  await reconcileUsage({ publisher: pub, now: new Date(), orgId: f.org });
  assert.equal(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "metering.orphan_source", targetId: orphan.id } }), 1, "reported once");
});

test("settlement: cancel-before-start releases, started work commits; a corrupted counter is recomputed from the ledger", async () => {
  const pub = fakePublisher();
  const a = await newRun(), b = await newRun();
  for (const id of [a, b]) await admitAndPublish({ sourceType: "test_run", sourceId: id, metering: root, publish: runSpec(id) }, pub, { modeOverride: "enforce" });
  await prisma.testRun.update({ where: { id: a }, data: { status: "failed", error: "Canceled by user" } }); // never started
  await prisma.testRun.update({ where: { id: b }, data: { status: "running", startedAt: new Date() } });
  const rep = await reconcileUsage({ publisher: pub, orgId: f.org });
  assert.equal(rep.released, 1);
  assert.equal(rep.committed, 1);
  let c = await counter();
  assert.deepEqual([c!.reserved, c!.committed], [0, 1]);
  await prisma.usageCounter.update({ where: { id: c!.id }, data: { reserved: 99, committed: -4 } });
  await recomputeCounters(prisma, f.org);
  c = await counter();
  assert.deepEqual([c!.reserved, c!.committed], [0, 1]);
});

test("seat admission: concurrent invites cannot exceed seats in enforce mode; observe mode only records", async () => {
  const actor = { type: "user" as const, id: OWNER };
  // Real users: the existing invite-by-email path writes userId "pending:<email>", which violates
  // the OrganizationMember.userId foreign key (pre-existing bug, reported separately).
  const users = Array.from({ length: 7 }, (_, i) => `seat-u${i}-${process.pid}`);
  for (const id of users) await prisma.user.upsert({ where: { id }, update: {}, create: { id } });
  try {
    const attempts = await Promise.allSettled(users.slice(0, 6).map((u) => admitSeat(f.org!, actor, (tx) => tx.organizationMember.create({ data: { orgId: f.org!, userId: u } }), { mode: "enforce" })));
    const reasons = attempts.filter((a) => a.status === "rejected").map((a) => (a as PromiseRejectedResult).reason?.code);
    assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 2);
    assert.deepEqual([...new Set(reasons)], ["SEAT_LIMIT"]);
    assert.equal(await prisma.organizationMember.count({ where: { orgId: f.org } }), 2);
    await admitSeat(f.org!, actor, (tx) => tx.organizationMember.create({ data: { orgId: f.org!, userId: users[6] } }), { mode: "observe" });
  } finally {
    await prisma.organizationMember.deleteMany({ where: { orgId: f.org } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  }
  assert.ok(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "entitlement.seat_over_limit_observed" } }) >= 1);
  assert.ok(await prisma.orgAuditEvent.count({ where: { orgId: f.org, action: "entitlement.seat_blocked" } }) >= 4);
});
