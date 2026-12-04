import test from "node:test";
import assert from "node:assert/strict";
import { repairCandidates, tryLiveSelectorProbeRepair } from "./live-selector-probe-rule.js";
import { validateAssertionIntent } from "./repair-policy.js";
import { validateInputsPreserved } from "./staged-repair.js";
import type { AiExecutionContext } from "./types.js";
import type { ElementDescription, ProbeOutcome, ProbeTarget } from "../../testmind/runtime/live-page-probe.js";

// Mirrors the legacy generator emission exactly: step title "N. Fill|Click <raw selector>"
// (JSON-escaped) and an empty step body holding the "// Missing locator ..." placeholder.
const FIXTURE_SPEC = `import { test, expect } from '@playwright/test';

test("Forgot password flow", async ({ page }, testInfo) => {
  await test.step("1. Navigate to /forgot-password", async () => {
    try {
      await page.goto(\`\${BASE_URL}/forgot-password\`);
      await ensurePageIdentity(page, "/forgot-password");
    } finally {
      await captureStepArtifact(page, testInfo, "1. Navigate to /forgot-password");
    }
  });
  await test.step("2. Fill [name=\\"forgot-email-input\\"]", async () => {
    try {
// Missing locator fields.forgot-email-input on /forgot-password; add it to shared locators and rerun generation.
    } finally {
      await captureStepArtifact(page, testInfo, "2. Fill [name=\\"forgot-email-input\\"]");
    }
  });
  await test.step("3. Click button[type=\\"submit\\"]", async () => {
    try {
// Missing locator buttons.button-type-submit on /forgot-password; add it to shared locators and rerun generation.
    } finally {
      await captureStepArtifact(page, testInfo, "3. Click button[type=\\"submit\\"]");
    }
  });
});

test("A different test", async ({ page }, testInfo) => {
  await test.step("1. Navigate to /login", async () => {
    try {
      await page.goto(\`\${BASE_URL}/login\`);
    } finally {
      await captureStepArtifact(page, testInfo, "1. Navigate to /login");
    }
  });
});
`;

function baseContext(overrides?: Partial<AiExecutionContext>): AiExecutionContext {
  return {
    mode: "repair",
    job: { runId: "run_1", testResultId: "result_1", testCaseId: "case_1", attemptId: "attempt_1", projectId: "project_1", totalFailed: 1, testTitle: "Forgot password flow", baseUrl: "https://staging.example.test" },
    scope: { projectId: "project_1", testCaseId: "case_1" },
    repoRoot: "/repo",
    repoRelativePath: "spec.ts",
    repoAbsolutePath: "/repo/spec.ts",
    specContent: FIXTURE_SPEC,
    failure: { testTitle: "Forgot password flow" },
    evidence: { failureClasses: ["missing_locator_comment"], artifacts: [] },
    ...overrides,
  } as AiExecutionContext;
}

function el(o: Partial<ElementDescription>): ElementDescription {
  return { tag: "div", type: null, role: null, accessibleName: null, testId: null, name: null, id: null, ariaLabel: null, label: null, placeholder: null, text: null, hasHref: false, contentEditable: false, editable: false, enabled: true, visible: true, ...o };
}
const emailInput = el({ tag: "input", type: "email", name: "forgot-email-input", editable: true });
const submitButton = el({ tag: "button", type: "submit", text: "Send reset link", accessibleName: "Send reset link" });

type Entry = { key: string; selector: string | null; matchCount: number | null; element?: ElementDescription };
function outcome(entries: Entry[]): ProbeOutcome {
  return {
    ok: true, authGated: false, finalUrl: "https://staging.example.test/forgot-password",
    results: entries.map((e) => ({ key: e.key, selectedSelector: e.selector, matchCount: e.matchCount, attemptedSelectors: e.selector ? [e.selector] : [], element: e.element })),
  };
}
const FIELD_OK: Entry = { key: "fields.forgot-email-input", selector: '[name="forgot-email-input"]', matchCount: 1, element: emailInput };
const BUTTON_OK: Entry = { key: "buttons.button-type-submit", selector: 'button[type="submit"]', matchCount: 1, element: submitButton };
// Authorized test data for the fill step (the legacy spec itself no longer carries the value).
const authorized = { resolveFillValue: (s: { name: string }) => (s.name === "forgot-email-input" ? "qa@example.test" : null) };

test("a fully resolved, unique, semantically verified repair is proposed for staged verification - no .first(), authorized value only", async () => {
  const result = await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => outcome([FIELD_OK, BUTTON_OK]) });
  assert.ok(result);
  const spec = result!.patchedSpec;
  assert.ok(spec.includes(`await page.locator("[name=\\"forgot-email-input\\"]").fill("qa@example.test");`));
  assert.ok(spec.includes(`await page.locator("button[type=\\"submit\\"]").click();`));
  assert.ok(!spec.includes(".first()"), "an ambiguous match must fail loudly at run time, not act on the first element");
  assert.ok(!spec.includes("qa+auto@example.com"), "no guessed value");
  assert.ok(!/Missing locator (fields|buttons)\.forgot|button-type-submit on/.test(spec.split('test("A different test"')[0]));
  assert.ok(spec.includes('await test.step("1. Navigate to /login"'), "the unrelated test is untouched");
  const d = result!.fixDetails as any;
  assert.equal(d.requiresStagedVerification, true);
  assert.deepEqual(d.authorizedFillValues, ["qa@example.test"]);
  assert.deepEqual(d.sideEffectSteps, ["buttons.button-type-submit"]);
  assert.match(result!.summary, /pending verification/);
  assert.equal(d.pendingLocatorPromotion.length, 2);
  assert.ok(d.pendingLocatorPromotion.every((p: any) => p.semanticVerified === true && p.matchCount === 1 && p.projectId === "project_1"));
});

test("six matching buttons: repair rejected (ambiguity is unresolved, never repaired)", async () => {
  const result = await tryLiveSelectorProbeRepair(baseContext(), {}, {
    ...authorized,
    probe: async () => outcome([FIELD_OK, { key: "buttons.button-type-submit", selector: "button", matchCount: 6, element: submitButton }]),
  });
  assert.equal(result, null);
});

test("wrong semantic element: repair rejected (a unique <div> for a click; a unique button for a fill; a different control's identity)", async () => {
  const div = el({ tag: "div", text: "Send reset link" });
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => outcome([FIELD_OK, { ...BUTTON_OK, element: div }]) }), null);
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => outcome([{ ...FIELD_OK, element: submitButton }, BUTTON_OK]) }), null);
  const otherInput = el({ tag: "input", type: "search", name: "site-search", editable: true });
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => outcome([{ ...FIELD_OK, selector: "[data-testid*=\"forgot-email-input\"]", element: otherInput }, BUTTON_OK]) }), null);
  const disabled = el({ ...submitButton, enabled: false });
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => outcome([FIELD_OK, { ...BUTTON_OK, element: disabled }]) }), null);
  // No element description at all (e.g. an older probe) is not evidence either.
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => outcome([FIELD_OK, { ...BUTTON_OK, element: undefined }]) }), null);
});

test("missing original fill value: repair declined before any browser work", async () => {
  let called = false;
  const result = await tryLiveSelectorProbeRepair(baseContext(), {}, { probe: async () => { called = true; return outcome([FIELD_OK, BUTTON_OK]); } });
  assert.equal(result, null);
  assert.equal(called, false);
});

test("unresolved secondary placeholder: no repair is proposed (all or nothing)", async () => {
  const result = await tryLiveSelectorProbeRepair(baseContext(), {}, {
    ...authorized,
    probe: async () => outcome([FIELD_OK, { key: "buttons.button-type-submit", selector: null, matchCount: null }]),
  });
  assert.equal(result, null);
});

test("placeholders on two pages, or more than one attempt may repair, decline instead of patching a subset", async () => {
  const twoPages = FIXTURE_SPEC.replace("buttons.button-type-submit on /forgot-password", "buttons.button-type-submit on /reset");
  let called = false;
  const probe = async () => { called = true; return outcome([FIELD_OK, BUTTON_OK]); };
  assert.equal(await tryLiveSelectorProbeRepair(baseContext({ specContent: twoPages }), {}, { ...authorized, probe }), null);
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), { maxSitesPerAttempt: 1 }, { ...authorized, probe }), null);
  assert.equal(called, false);
});

test("bare 'input' and 'button' are never repair candidates; every target carries the step's identity", async () => {
  assert.ok(!repairCandidates({ name: "forgot-email-input", rawSelectorText: '[name="forgot-email-input"]' }).some((c) => c === "input" || c === "button"));
  let targets: ProbeTarget[] = [];
  await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async (_u, t) => { targets = t; return outcome([]); } });
  assert.equal(targets.length, 2);
  for (const t of targets) {
    assert.ok(!t.candidates.includes("input") && !t.candidates.includes("button"));
    assert.ok(t.identity && (t.identity.tokens.length > 0 || t.identity.originalSelector));
  }
  assert.ok(targets.find((t) => t.kind === "fill")!.identity!.tokens.includes("forgot-email-input"));
});

test("negative-test values and assertions are preserved by the patch; a changed value is caught", async () => {
  const negative = FIXTURE_SPEC
    .replace(/test\("Forgot password flow", async \(\{ page \}, testInfo\) => \{\r?\n/, (m) => `${m}  await page.locator("#age").fill("-1");\n`)
    .replace('      await captureStepArtifact(page, testInfo, "3. Click', '      await expect(page.getByText("Enter a valid age")).toBeVisible();\n      await captureStepArtifact(page, testInfo, "3. Click');
  const result = await tryLiveSelectorProbeRepair(baseContext({ specContent: negative }), {}, { ...authorized, probe: async () => outcome([FIELD_OK, BUTTON_OK]) });
  assert.ok(result);
  const authorizedValues = (result!.fixDetails as any).authorizedFillValues;
  assert.equal(validateAssertionIntent(negative, result!.patchedSpec), null);
  assert.equal(validateInputsPreserved(negative, result!.patchedSpec, authorizedValues), null);
  assert.ok(result!.patchedSpec.includes('fill("-1")') && result!.patchedSpec.includes('getByText("Enter a valid age")'));
  const weakened = result!.patchedSpec.replace('fill("-1")', 'fill("25")');
  assert.match(String(validateInputsPreserved(negative, weakened, authorizedValues)), /removed or changed a test input/);
  const invented = result!.patchedSpec.replace('fill("qa@example.test")', 'fill("qa+auto@example.com")');
  assert.match(String(validateInputsPreserved(negative, invented, authorizedValues)), /not from the test specification or authorized test data/);
});

test("returns null and never probes when the page path looks auth-gated", async () => {
  let called = false;
  const result = await tryLiveSelectorProbeRepair(baseContext({ specContent: FIXTURE_SPEC.replace(/\/forgot-password/g, "/login") }), {}, { ...authorized, probe: async () => { called = true; return outcome([]); } });
  assert.equal(result, null);
  assert.equal(called, false);
});

test("returns null without a baseUrl, without the failure class, on probe ok:false, and on a hung probe", async () => {
  const noBase = baseContext();
  (noBase.job as any).baseUrl = undefined;
  assert.equal(await tryLiveSelectorProbeRepair(noBase, {}, { ...authorized, probe: async () => outcome([FIELD_OK, BUTTON_OK]) }), null);
  assert.equal(await tryLiveSelectorProbeRepair(baseContext({ evidence: { failureClasses: ["some_other_class"], artifacts: [] } } as any), {}, { ...authorized, probe: async () => outcome([FIELD_OK, BUTTON_OK]) }), null);
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), {}, { ...authorized, probe: async () => ({ ok: false, authGated: false, reason: "Navigation failed: timeout" }) }), null);
  assert.equal(await tryLiveSelectorProbeRepair(baseContext(), { totalBudgetMs: 200 }, { ...authorized, probe: () => new Promise(() => {}) }), null);
});
