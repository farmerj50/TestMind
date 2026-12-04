import test from "node:test";
import assert from "node:assert/strict";
import { tryRuleBasedRepair } from "./repair-executor.js";
import type { AiExecutionContext } from "./types.js";

// Regression fixture for a real, captured self-heal failure: the strict-mode-first/
// strict-mode-href rules searched the WHOLE spec file instead of the failing test's own
// block, so they matched an unrelated line inside the shared `snapshotSignals` helper
// (present in every generated spec, defined before any test() block) instead of the
// actual failing locator - producing a no-op patch (a redundant `.first().first()`) that
// was guaranteed to fail identically on rerun, which it did, live, twice.
function buildSpec(failingBlock: string) {
  return [
    'import { test, expect, type Page } from "@playwright/test";',
    "",
    "async function snapshotSignals(page: Page, signals: any) {",
    "  try {",
    "    signals.url = page.url();",
    "    signals.dom.h1 = await page.locator('h1').first().innerText().catch(() => undefined);",
    "    signals.dom.bodyText = (await page.locator('body').innerText().catch(() => '')).slice(0, 2000);",
    "  } catch {}",
    "}",
    "",
    'test("Unrelated passing test", async ({ page }) => {',
    "  await expect(page.getByText('Welcome')).toBeVisible();",
    "});",
    "",
    failingBlock,
  ].join("\n");
}

function baseContext(overrides: Partial<AiExecutionContext>): AiExecutionContext {
  return {
    mode: "repair",
    job: {} as AiExecutionContext["job"],
    scope: { projectId: "p1" },
    repoRoot: "/repo",
    repoRelativePath: "spec.ts",
    repoAbsolutePath: "/repo/spec.ts",
    evidence: { artifacts: [], failureClasses: [] },
    failure: {},
    ...overrides,
  };
}

test("strict-mode-first no longer hides ambiguity by picking the first element", () => {
  const failingBlock = [
    'test("Nav links resolve", async ({ page }) => {',
    "  await expect(page.getByRole('link', { name: 'Home' })).toBeVisible();",
    "});",
  ].join("\n");
  const specContent = buildSpec(failingBlock);

  const context = baseContext({
    specContent,
    failure: {
      testTitle: "Nav links resolve",
      message: 'Error: strict mode violation: getByRole(\'link\', { name: \'Home\' }) resolved to 2 elements',
    },
  });

  assert.throws(() => tryRuleBasedRepair(context), /Ambiguous locator requires verified identity/);
});

test("strict-mode-href cannot invent target identity from the failure output", () => {
  const failingBlock = [
    'test("Nav links resolve", async ({ page }) => {',
    "  await expect(page.getByRole('link', { name: 'Home' })).toBeVisible();",
    "});",
  ].join("\n");
  const specContent = buildSpec(failingBlock);

  const context = baseContext({
    specContent,
    failure: {
      testTitle: "Nav links resolve",
      message:
        'Error: strict mode violation: getByRole(\'link\') resolved to 2 elements:\n  - <a href="/about">…</a>',
    },
  });

  assert.throws(() => tryRuleBasedRepair(context), /Ambiguous locator requires verified identity/);
});

test("strict-mode decline is terminal even when the selected test cannot be found", () => {
  const failingBlock = [
    'test("Nav links resolve", async ({ page }) => {',
    "  await expect(page.getByRole('link', { name: 'Home' })).toBeVisible();",
    "});",
  ].join("\n");
  const specContent = buildSpec(failingBlock);

  const context = baseContext({
    specContent,
    failure: {
      // No matching test title in the spec at all.
      testTitle: "Some test that does not exist in this spec",
      message: "Error: strict mode violation: getByRole('link') resolved to 2 elements",
    },
  });

  assert.throws(() => tryRuleBasedRepair(context), /Ambiguous locator requires verified identity/);
});
