// Verify-before-publish for live-probe repairs, with local files and an in-memory attempt store.
// Nothing here launches a browser or contacts any application.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  finalizeStagedRepair,
  introducedSideEffects,
  isStagedRepair,
  publishStagedRepair,
  stageAndVerifyRepair,
  validateInputsPreserved,
  type StageDeps,
} from "./staged-repair.js";
import type { AiExecutionContext } from "./types.js";
import type { RuleRepairResult } from "./repair-executor.js";

const ORIGINAL = `import { test, expect } from '@playwright/test';

test("Reset flow", async ({ page }) => {
  await page.goto("/forgot-password");
  await page.locator("#email").fill("not-an-email");
  await test.step("2. Click [data-testid=\\"reset-send-btn\\"]", async () => {
    try {
// Missing locator buttons.reset-send-btn on /forgot-password; add it to shared locators and rerun generation.
    } finally {}
  });
  await expect(page.getByText("Enter a valid email")).toBeVisible();
});
`;
const PATCHED = ORIGINAL.replace(/\/\/ Missing locator .*\n/, `await page.locator("[data-testid=\\"reset-send-btn\\"]").click();\n`);

function setup(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tm-staged-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = path.join(root, "generated", "proj", "reset.spec.ts");
  const mirror = path.join(root, "curated", "suite", "reset.spec.ts");
  for (const f of [primary, mirror]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ORIGINAL); }
  const state: { attempt: any; passed: Set<string>; created: any[]; queued: number; approvals: any[] } = {
    attempt: { id: "att1", status: "running", runId: "run_orig", testCaseId: "case_1", originalSpec: null, repairedSpec: null, targetSpec: null, response: null },
    passed: new Set(), created: [], queued: 0, approvals: [],
  };
  const db = {
    testHealingAttempt: {
      update: async ({ data }: any) => { Object.assign(state.attempt, data); },
      findUnique: async () => ({ ...state.attempt }),
    },
    testCase: { findUnique: async () => ({ title: "Reset flow" }) },
    testResult: { findFirst: async ({ where }: any) => (state.passed.has(`${where.runId}:${where.testCaseId}:${where.status}`) ? { id: "r" } : null) },
  };
  const context = {
    job: { runId: "run_orig", testCaseId: "case_1", attemptId: "att1", projectId: "proj_A", baseUrl: "https://staging.example.test" },
    scope: { projectId: "proj_A", testCaseId: "case_1" },
    repoRoot: root, repoRelativePath: "generated/proj/reset.spec.ts", repoAbsolutePath: primary,
    specContent: ORIGINAL, failure: { testTitle: "Reset flow" }, evidence: { failureClasses: ["missing_locator_comment"], artifacts: [] },
  } as unknown as AiExecutionContext;
  const repair = (patched = PATCHED): RuleRepairResult => ({
    kind: "rule", patchedSpec: patched, summary: "Proposed live-probe repair for 1 step(s); pending verification", note: "rule-based live-selector-probe", fixType: "rule_fixed",
    fixDetails: { tier: "live-probe", requiresStagedVerification: true, authorizedFillValues: [], pendingLocatorPromotion: [] },
  });
  const deps = (approval: "approved" | "not_required" | "unavailable" | Error): StageDeps => ({
    db: db as any,
    root,
    approve: async (_id, _ctx, _spec, opts) => { state.approvals.push(opts); if (approval instanceof Error) throw approval; return approval; },
    mirrors: async (projectId) => (projectId === "proj_A" ? [mirror] : []),
    createVerificationRun: async (input) => { state.created.push(input); return { runId: "verify_1", queue: async () => { state.queued++; } }; },
  });
  const read = (f: string) => fs.readFileSync(f, "utf8");
  return { root, primary, mirror, state, db, context, repair, deps, read };
}

test("static checks: a new click is a side effect; inputs must be preserved; the live-probe result is routed to staging", () => {
  assert.deepEqual(introducedSideEffects(ORIGINAL, PATCHED), ["click"]);
  assert.deepEqual(introducedSideEffects(ORIGINAL, ORIGINAL), []);
  assert.equal(validateInputsPreserved(ORIGINAL, PATCHED), null);
  assert.match(String(validateInputsPreserved(ORIGINAL, PATCHED.replace('"not-an-email"', '"qa@example.test"'))), /removed or changed a test input/);
  assert.equal(isStagedRepair({ kind: "rule", fixDetails: { requiresStagedVerification: true } }), true);
  assert.equal(isStagedRepair({ kind: "rule", fixDetails: { rule: "strict-mode-first" } }), true);
  assert.equal(isStagedRepair({ kind: 'llm' }), true);
});

test("unauthorized click: no approval available -> held for review, nothing staged, queued or written", async (t) => {
  const s = setup(t);
  const out = await stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair() }, s.deps("unavailable"));
  assert.equal(out, "needs_review");
  assert.deepEqual(s.state.approvals, [{ required: true }], "a repair adding a click demands approval");
  assert.equal(s.state.created.length, 0);
  assert.equal(s.state.queued, 0);
  assert.equal(s.state.attempt.status, "needs_review");
  assert.equal(s.state.attempt.response.rerunQueued, false);
  assert.deepEqual(s.state.attempt.response.sideEffects, ["click"]);
  assert.equal(s.read(s.primary), ORIGINAL);
  assert.equal(s.read(s.mirror), ORIGINAL);
  assert.equal(fs.existsSync(path.join(s.root, "heal-staging")), false);
});

test("approval denied: the repair is not staged or executed and the spec is untouched", async (t) => {
  const s = setup(t);
  await assert.rejects(stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair() }, s.deps(new Error("Repair was not approved"))), /not approved/);
  assert.equal(s.state.queued, 0);
  assert.equal(s.read(s.primary), ORIGINAL);
  assert.equal(fs.existsSync(path.join(s.root, "heal-staging", "att1")), false);
});

test("a patch that changes a test input is refused before approval or staging", async (t) => {
  const s = setup(t);
  await assert.rejects(stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair(PATCHED.replace('"not-an-email"', '"ok@example.test"')) }, s.deps("approved")), /changed a test input/);
  assert.equal(s.state.approvals.length, 0);
  assert.equal(s.state.queued, 0);
});

test("failed verification: original spec and mirror unchanged, attempt failed, evidence retained, nothing promoted", async (t) => {
  const s = setup(t);
  assert.equal(await stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair() }, s.deps("approved")), "verifying");
  const staged = s.state.attempt.response.staged;
  assert.equal(s.state.queued, 1);
  assert.equal(s.state.created[0].stagedPath, staged.stagedPath);
  assert.ok(staged.stagedPath.startsWith(path.join(s.root, "heal-staging", "att1")), "proposal lives in an isolated folder");
  assert.equal(s.read(staged.stagedPath), PATCHED);
  assert.equal(s.read(s.primary), ORIGINAL, "active spec untouched before verification");
  assert.equal(s.read(s.mirror), ORIGINAL, "curated copy untouched before verification");
  assert.equal(s.state.attempt.status, "running");

  let promoted = 0;
  const out = await finalizeStagedRepair({ attemptId: "att1", runId: "verify_1", summary: { passed: 0, failed: 1, total: 1 }, runOk: false }, { db: s.db as any, authorize: async () => {}, promote: async () => { promoted++; } });
  assert.equal(out, "failed");
  assert.equal(s.state.attempt.status, "failed");
  assert.match(s.state.attempt.error, /repair_failed: verification did not pass/);
  assert.equal(s.read(s.primary), ORIGINAL);
  assert.equal(s.read(s.mirror), ORIGINAL);
  assert.equal(fs.existsSync(staged.stagedPath), true);
  assert.equal(promoted, 0);
});

test("a run that is 'ok' but did not pass the attempt's own test case does not publish", async (t) => {
  const s = setup(t);
  await stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair() }, s.deps("approved"));
  const out = await finalizeStagedRepair({ attemptId: "att1", runId: "verify_1", summary: { passed: 1, failed: 0, total: 1 }, runOk: true }, { db: s.db as any, authorize: async () => {} });
  assert.equal(out, "failed");
  assert.equal(s.read(s.primary), ORIGINAL);
});

test("successful approved verification: journaled publication to spec and mirror, then (and only then) promoted", async (t) => {
  const s = setup(t);
  await stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair() }, s.deps("approved"));
  const staged = s.state.attempt.response.staged;
  assert.equal(await finalizeStagedRepair({ attemptId: "att1", runId: "other_run", summary: { passed: 1, failed: 0, total: 1 }, runOk: true }, { db: s.db as any, authorize: async () => {} }), "ignored", "only its own verification run can finalize it");
  s.state.passed.add("verify_1:case_1:passed");
  const promotedWhenPublished: string[] = [];
  const out = await finalizeStagedRepair({ attemptId: "att1", runId: "verify_1", summary: { passed: 1, failed: 0, total: 1 }, runOk: true }, {
    db: s.db as any, authorize: async () => {},
    promote: async (a) => { promotedWhenPublished.push(`${a.id}:${s.read(s.primary) === PATCHED}`); },
  });
  assert.equal(out, "succeeded");
  assert.equal(s.read(s.primary), PATCHED);
  assert.equal(s.read(s.mirror), PATCHED);
  assert.deepEqual(promotedWhenPublished, ["att1:true"]);
  assert.equal(s.state.attempt.status, "succeeded");
  assert.equal(s.state.attempt.response.staged.outcome, "published");
  assert.equal(fs.existsSync(staged.stagedPath), true);
  assert.equal(fs.existsSync(path.join(staged.stageDir, 'publication.json')), true);
  for (const dir of [path.dirname(s.primary), path.dirname(s.mirror)]) assert.deepEqual(fs.readdirSync(dir), ["reset.spec.ts"], "no temp files left behind");
  // A second finalize (duplicate worker callback) is a no-op.
  assert.equal(await finalizeStagedRepair({ attemptId: "att1", runId: "verify_1", summary: { passed: 1, failed: 0, total: 1 }, runOk: true }, { db: s.db as any, authorize: async () => {} }), "ignored");
});

test("a spec edited after the proposal is never overwritten; no file is partially published", async (t) => {
  const s = setup(t);
  await stageAndVerifyRepair({ attemptId: "att1", context: s.context, repairResult: s.repair() }, s.deps("approved"));
  const edited = ORIGINAL.replace("Reset flow", "Reset flow (edited by a person)");
  fs.writeFileSync(s.primary, edited);
  s.state.passed.add("verify_1:case_1:passed");
  const out = await finalizeStagedRepair({ attemptId: "att1", runId: "verify_1", summary: { passed: 1, failed: 0, total: 1 }, runOk: true }, { db: s.db as any, authorize: async () => {} });
  assert.equal(out, "failed");
  assert.match(s.state.attempt.error, /changed since the repair was proposed/);
  assert.equal(s.read(s.primary), edited);
  assert.equal(s.read(s.mirror), ORIGINAL);
});

test("publishStagedRepair refuses when the staged file is not what was verified", async (t) => {
  const s = setup(t);
  const staged = path.join(s.root, "staged.spec.ts");
  fs.writeFileSync(staged, PATCHED + "// tampered\n");
  const r = await publishStagedRepair({ primary: s.primary, mirrors: [s.mirror], originalSpec: ORIGINAL, patchedSpec: PATCHED, stagedPath: staged });
  assert.equal(r.ok, false);
  assert.equal(s.read(s.primary), ORIGINAL);
});

test("cross-project isolation: mirrors come only from the attempt's own project", async (t) => {
  const s = setup(t);
  const foreign = { ...s.context, scope: { projectId: "proj_B", testCaseId: "case_1" } } as unknown as AiExecutionContext;
  await assert.rejects(stageAndVerifyRepair({ attemptId: "att1", context: foreign, repairResult: s.repair() }, s.deps("approved")), /association mismatch/);
  assert.equal(s.state.queued, 0);
});
