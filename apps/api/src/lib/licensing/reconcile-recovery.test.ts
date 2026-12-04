// Reconciliation and recovery against REAL Redis + BullMQ (a throwaway queue no worker consumes,
// so nothing executes): crash before publish, queue outage, Redis losing published jobs, no
// double execution of started work, and the reconcile script itself.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Queue } from "bullmq";
import { prisma } from "../../prisma.js";
import { createQueueRedisConnection } from "../../runner/redis.js";
import { admitInTx, publishOutbox, type Publisher, type PublishSpec } from "./admission.js";
import { reconcileUsage } from "./reconcile.js";

const PID = process.pid;
const OWNER = `rec-owner-${PID}`;
const queue = new Queue(`tm-reconcile-validation-${PID}`, { connection: createQueueRedisConnection(`tm-reconcile-validation-${PID}`) });
let outage = false;
const realPublisher: Publisher = {
  async publish(spec) { if (outage) throw new Error("ECONNREFUSED (simulated Redis outage)"); await queue.add(spec.name, spec.data as any, spec.opts as any); },
  async exists(spec) { if (outage) throw new Error("ECONNREFUSED"); return !!(await queue.getJob((spec.opts as any).jobId)); },
};
const F: Record<string, string> = {};
const LATER = () => new Date(Date.now() + 10 * 60_000);
const root = { kind: "root" as const, actor: { type: "user" as const, id: OWNER }, origin: "manual" as const };
const spec = (id: string): PublishSpec => ({ queue: "test-runs", name: "execute", data: { runId: id }, opts: { jobId: id, removeOnComplete: true } });
async function crashAfterCommit() {
  const run = await prisma.testRun.create({ data: { projectId: F.project, status: "queued" } });
  await prisma.$transaction((tx) => admitInTx(tx, { sourceType: "test_run", sourceId: run.id, metering: root, publish: spec(run.id) }, { modeOverride: "observe" }));
  return run.id;
}

before(async () => {
  await prisma.user.upsert({ where: { id: OWNER }, update: {}, create: { id: OWNER } });
  F.org = (await prisma.organization.create({ data: { name: "Recovery", slug: `rec-${PID}`, ownerId: OWNER } })).id;
  F.project = (await prisma.project.create({ data: { name: "rec", repoUrl: "https://app.example.test", ownerId: OWNER, orgId: F.org } })).id;
});
after(async () => {
  await queue.obliterate({ force: true }).catch(() => {});
  await queue.close();
  await prisma.usageReservation.deleteMany({ where: { orgId: F.org } });
  await prisma.usageCounter.deleteMany({ where: { orgId: F.org } });
  await prisma.orgAuditEvent.deleteMany({ where: { orgId: F.org } });
  await prisma.testRun.deleteMany({ where: { projectId: F.project } });
  await prisma.project.deleteMany({ where: { id: F.project } });
  await prisma.organization.deleteMany({ where: { id: F.org } });
  await prisma.user.deleteMany({ where: { id: OWNER } });
  await prisma.$disconnect();
});

test("crash between commit and publish: work reaches the real queue exactly once", async () => {
  const id = await crashAfterCommit();
  assert.equal(await queue.getJob(id), undefined, "nothing was published before the crash");
  const r1 = await reconcileUsage({ publisher: realPublisher, now: LATER(), orgId: F.org });
  assert.ok(r1.republished.includes(`test_run:${id}`));
  assert.ok(await queue.getJob(id), "job is in Redis");
  await reconcileUsage({ publisher: realPublisher, now: LATER(), orgId: F.org });
  assert.equal((await queue.getJobs(["waiting", "delayed", "prioritized"])).filter((j) => j.id === id).length, 1, "republishing is idempotent (same jobId)");
});

test("queue outage: the entry stays pending with the error recorded, then publishes after recovery", async () => {
  const run = await prisma.testRun.create({ data: { projectId: F.project, status: "queued" } });
  await prisma.$transaction((tx) => admitInTx(tx, { sourceType: "test_run", sourceId: run.id, metering: root, publish: spec(run.id) }, { modeOverride: "observe" }));
  outage = true;
  try {
    assert.equal(await publishOutbox("test_run", run.id, realPublisher), "pending", "API path keeps the work, it does not release it");
    await reconcileUsage({ publisher: realPublisher, now: LATER(), orgId: F.org });
    const r = await prisma.usageReservation.findFirst({ where: { sourceId: run.id } });
    assert.equal(r!.publishState, "pending");
    assert.equal(r!.status, "reserved", "quota still held for the work");
    assert.match(r!.lastError ?? "", /ECONNREFUSED/);
  } finally { outage = false; }
  await reconcileUsage({ publisher: realPublisher, now: LATER(), orgId: F.org });
  assert.ok(await queue.getJob(run.id));
  assert.equal((await prisma.usageReservation.findFirst({ where: { sourceId: run.id } }))!.publishState, "published");
});

test("Redis loses published jobs: queued work is republished; started work is never re-run", async () => {
  const waiting = await crashAfterCommit();
  const started = await crashAfterCommit();
  await reconcileUsage({ publisher: realPublisher, now: LATER(), orgId: F.org });
  assert.ok(await queue.getJob(waiting) && await queue.getJob(started));
  await prisma.testRun.update({ where: { id: started }, data: { status: "running", startedAt: new Date() } });
  await queue.obliterate({ force: true }); // simulated Redis data loss
  await prisma.usageReservation.updateMany({ where: { sourceId: { in: [waiting, started] } }, data: { updatedAt: new Date(Date.now() - 10 * 60_000) } });
  const r = await reconcileUsage({ publisher: realPublisher, now: new Date(), orgId: F.org });
  assert.ok(r.recoveredLost.includes(`test_run:${waiting}`));
  assert.ok(!r.recoveredLost.includes(`test_run:${started}`), "a started run is never republished");
  assert.ok(await queue.getJob(waiting));
  assert.equal(await queue.getJob(started), undefined);
  const again = await reconcileUsage({ publisher: realPublisher, now: new Date(), orgId: F.org });
  assert.deepEqual(again.recoveredLost, [], "no duplicate recovery while the job is present");
});

test("the reconcile script runs end-to-end and reports JSON (dry-publish, fixture org only)", async () => {
  const out = execFileSync(process.execPath, ["--import", "tsx", "src/scripts/reconcile-usage.ts", "--org", F.org, "--dry-publish"], { encoding: "utf8", timeout: 120_000 });
  const report = JSON.parse(out.slice(out.indexOf("{")));
  for (const k of ["republished", "recoveredLost", "abandoned", "committed", "released", "orphans", "countersRecomputed"]) assert.ok(k in report, k);
});
