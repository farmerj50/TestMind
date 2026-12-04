import assert from "node:assert/strict";
import test from "node:test";
import { persistExecutionAttribution, recordExecutionDenial } from "./execution-attribution.js";

type Row = Record<string, any> & { id: string };

function fixtureDb(input: { runs?: Row[]; jobs?: Row[] } = {}) {
  const runs = new Map((input.runs ?? []).map((row) => [row.id, { ...row }]));
  const jobs = new Map((input.jobs ?? []).map((row) => [row.id, { ...row }]));
  const db = {
    testRun: {
      findUnique: async ({ where }: any) => runs.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const next = { ...runs.get(where.id), ...data } as Row;
        runs.set(where.id, next);
        return next;
      },
    },
    operatorJob: {
      findUnique: async ({ where }: any) => jobs.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const next = { ...jobs.get(where.id), ...data } as Row;
        jobs.set(where.id, next);
        return next;
      },
    },
  };
  return { db: db as any, runs, jobs };
}

test("manual TestRun stores the authenticated user, project-bound suite, origin, run id, and existing submission time", async () => {
  const createdAt = new Date("2026-12-04T12:00:00Z");
  const f = fixtureDb({ runs: [{ id: "run-manual", projectId: "project-a", trigger: "user", paramsJson: { suiteId: "suite-a" }, rerunOfId: null, actorType: null, actorId: null, createdAt }] });
  const out = await persistExecutionAttribution(f.db, { sourceType: "test_run", sourceId: "run-manual", metering: { kind: "root", actor: { type: "user", id: "user-a" }, origin: "manual" } });

  assert.deepEqual(out?.actor, { type: "user", id: "user-a" });
  assert.deepEqual(out?.trace, { origin: "manual", suiteId: "suite-a", rootSourceType: "test_run", rootSourceId: "run-manual" });
  assert.equal(f.runs.get("run-manual")?.projectId, "project-a");
  assert.equal(f.runs.get("run-manual")?.createdAt, createdAt, "the existing submission timestamp is retained");
});

test("service-principal API attribution overrides client identity and origin substitutions", async () => {
  const f = fixtureDb({ jobs: [{
    id: "job-api", projectId: "project-b", actorType: null, actorId: null,
    contextJson: { suiteId: "suite-b", requestedVia: { principalId: "spoofed" }, executionTrace: { origin: "schedule", actorId: "spoofed" } },
  }] });
  const out = await persistExecutionAttribution(f.db, { sourceType: "operator_job", sourceId: "job-api", metering: { kind: "root", actor: { type: "service", id: "principal-real" }, origin: "api" } });

  assert.deepEqual(out?.actor, { type: "service", id: "principal-real" });
  assert.equal(out?.projectId, "project-b", "project identity comes from the persisted source row");
  assert.equal(out?.trace.origin, "api");
  assert.equal((f.jobs.get("job-api")?.contextJson as any).executionTrace.actorId, undefined);
});

test("autonomous QE admission records a user initiator and autonomous origin", async () => {
  const f = fixtureDb({ jobs: [{ id: "job-qe", projectId: "project-a", actorType: null, actorId: null, contextJson: { autonomous: true } }] });
  const out = await persistExecutionAttribution(f.db, { sourceType: "operator_job", sourceId: "job-qe", metering: { kind: "root", actor: { type: "user", id: "qe-user" }, origin: "autonomous" } });
  assert.deepEqual([out?.actor.type, out?.actor.id, out?.trace.origin], ["user", "qe-user", "autonomous"]);
});

test("scheduled and workflow roots retain distinct server-derived origins", async () => {
  const f = fixtureDb({ jobs: [
    { id: "job-schedule", projectId: "project-a", actorType: null, actorId: null, contextJson: { triggeredBy: "schedule" } },
    { id: "job-workflow", projectId: "project-a", actorType: null, actorId: null, contextJson: { triggeredBy: "workflow", suiteId: "suite-a" } },
  ] });
  const scheduled = await persistExecutionAttribution(f.db, { sourceType: "operator_job", sourceId: "job-schedule", metering: { kind: "root", actor: { type: "system", id: "schedule:one" }, origin: "schedule" } });
  const workflow = await persistExecutionAttribution(f.db, { sourceType: "operator_job", sourceId: "job-workflow", metering: { kind: "root", actor: { type: "user", id: "workflow-initiator" }, origin: "workflow" } });
  assert.deepEqual([scheduled?.actor.id, scheduled?.trace.origin], ["schedule:one", "schedule"]);
  assert.deepEqual([workflow?.actor.id, workflow?.trace.origin, workflow?.trace.suiteId], ["workflow-initiator", "workflow", "suite-a"]);
});

test("repair TestRun inherits the root initiator and links to both root execution and parent run", async () => {
  const f = fixtureDb({
    jobs: [{ id: "job-qe", projectId: "project-a", actorType: "user", actorId: "originator", contextJson: { executionTrace: { origin: "autonomous", rootSourceType: "operator_job", rootSourceId: "job-qe", suiteId: "suite-a" } } }],
    runs: [{ id: "run-repair", projectId: "project-a", trigger: "self-heal", rerunOfId: "run-original", actorType: null, actorId: null, paramsJson: {} }],
  });
  const out = await persistExecutionAttribution(f.db, { sourceType: "test_run", sourceId: "run-repair", metering: { kind: "child", rootType: "operator_job", rootId: "job-qe" } });
  assert.deepEqual(out?.actor, { type: "user", id: "originator" });
  assert.deepEqual(out?.trace, { origin: "repair", suiteId: "suite-a", parentRunId: "run-original", rootSourceType: "operator_job", rootSourceId: "job-qe" });
});

test("API retries retain an explicit relationship to the original execution", async () => {
  const f = fixtureDb({ jobs: [{ id: "job-retry", projectId: "project-a", actorType: null, actorId: null, contextJson: { retryOf: "job-original" } }] });
  const out = await persistExecutionAttribution(f.db, { sourceType: "operator_job", sourceId: "job-retry", metering: { kind: "root", actor: { type: "service", id: "principal" }, origin: "api" } });
  assert.equal(out?.trace.retryOf, "job-original");
  assert.equal(out?.trace.rootSourceId, "job-retry");
});

test("denied organization execution audit contains no request body, source, token, or secret material", async () => {
  let written: any;
  const db = { orgAuditEvent: { create: async ({ data }: any) => { written = data; return data; } } };
  await recordExecutionDenial({ orgId: "org-a", actor: { type: "user", id: "user-a" }, projectId: "project-a", origin: "manual", reason: "project_access_denied" }, db as any);

  assert.deepEqual(written.metadataJson, { origin: "manual", reason: "project_access_denied" });
  assert.deepEqual(Object.keys(written.metadataJson).sort(), ["origin", "reason"]);
  assert.equal(written.targetId, "project-a");
});

test("user-owned denial produces no unsupported organization audit write", async () => {
  let writes = 0;
  const db = { orgAuditEvent: { create: async () => { writes += 1; } } };
  await recordExecutionDenial({ orgId: null, actor: { type: "user", id: "user-a" }, projectId: "project-a", origin: "manual", reason: "project_access_denied" }, db as any);
  assert.equal(writes, 0);
});
