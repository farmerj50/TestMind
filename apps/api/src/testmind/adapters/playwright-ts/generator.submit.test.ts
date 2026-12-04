// Form-submit generation: the ACTUAL submit control is resolved (including type="button" elements
// with JavaScript handlers), and a missing generic selector never becomes a guaranteed failure.
// The browser tests run the generated spec with the real Playwright runner against LOCAL fixtures.
// Login-route specs include the generator's sharedLogin step, so the fixtures are realistic login pages.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { execa } from "execa";
import { emitSpecFile, GENERIC_SUBMIT_FALLBACKS, isGenericSubmitSelector, submitControlCandidates } from "./generator.js";

const require = createRequire(import.meta.url);
const GENERIC = "button[type='submit'], input[type='submit']";
// Shape of the real Bes /login locator store: a mode-toggle "Sign In" and the real submit button.
const besStore = { pages: { "/login": { buttons: {
  "sign-in": 'button:has-text("Sign In")',
  "button-has-text-sign-in": 'button:has-text("Sign In")',
  "data-testid-auth-mode-login-btn": '[data-testid="auth-mode-login-btn"]',
  "data-testid-auth-submit-btn": '[data-testid="auth-submit-btn"]',
  "forgot-password": 'button:has-text("Forgot password?")',
}, fields: { "auth-email-input": '[data-testid="auth-email-input"]' } } } };
const submitCase = (extra: any[] = []) => [{ id: "t1", name: "Form submits – /login", group: { page: "/login" }, steps: [{ kind: "goto", url: "/login" }, { kind: "click", selector: GENERIC }, ...extra] }] as any;

test("generic submit selectors are recognised; specific selectors are not", () => {
  assert.equal(isGenericSubmitSelector(GENERIC), true);
  assert.equal(isGenericSubmitSelector('button[type="submit"]'), true);
  assert.equal(isGenericSubmitSelector('[data-testid="auth-submit-btn"]'), false);
  assert.equal(isGenericSubmitSelector("button[type='submit'], .other"), false);
  assert.equal(isGenericSubmitSelector(undefined), false);
});

test("candidates: observed submit test id first, then verb-labelled buttons, generic type=submit only as fallback", () => {
  const c = submitControlCandidates(besStore as any, "/login");
  assert.equal(c[0], '[data-testid="auth-submit-btn"]', "the explicit submit control wins over the mode toggle");
  assert.ok(c.indexOf('button:has-text("Sign In")') > 0);
  assert.ok(!c.includes('[data-testid="auth-mode-login-btn"]'), "a mode toggle is not a submit control");
  assert.ok(!c.includes('button:has-text("Forgot password?")'));
  assert.deepEqual(c.slice(-GENERIC_SUBMIT_FALLBACKS.length), GENERIC_SUBMIT_FALLBACKS);
  assert.deepEqual(submitControlCandidates({ pages: {} } as any, "/login"), GENERIC_SUBMIT_FALLBACKS, "no observations: generic fallbacks only");
});

test("generated spec never bakes in a guaranteed failure for a missing generic submit selector", () => {
  for (const store of [besStore, { pages: {} }]) {
    const spec = emitSpecFile("/login", submitCase(), { locatorStore: store, baseUrl: "http://127.0.0.1:1" });
    assert.ok(!spec.includes("GENERATED_LOCATOR_MISSING"), "no Promise.reject baked into the spec");
    assert.match(spec, /findFirstWorkingLocator\(page, \{ candidates: \[/);
    assert.doesNotMatch(spec.split("Form submits")[1] ?? "", /region: "navigation"/, "submit resolution is not confined to the navigation landmark");
  }
  // A SPECIFIC selector that is missing still fails loudly (unchanged behaviour).
  const specific = emitSpecFile("/login", [{ id: "t2", name: "Click missing", group: { page: "/login" }, steps: [{ kind: "goto", url: "/login" }, { kind: "click", selector: "#no-such-control" }] }] as any, { locatorStore: besStore, baseUrl: "http://127.0.0.1:1" });
  assert.match(specific, /GENERATED_LOCATOR_MISSING/);
});

async function runGenerated(t: any, html: string, extraSteps: any[]) {
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(html); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tm-gen-submit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "login.spec.ts"), emitSpecFile("/login", submitCase(extraSteps), { locatorStore: besStore, baseUrl: base }));
  const report = path.join(dir, "report.json");
  fs.writeFileSync(path.join(dir, "playwright.config.cjs"), `module.exports = { testDir: '.', timeout: 30000, workers: 1, retries: 0, reporter: [['json', { outputFile: ${JSON.stringify(report)} }]], use: { baseURL: ${JSON.stringify(base)}, headless: true, trace: 'off', screenshot: 'off' } };`);
  const run = await execa(process.execPath, [require.resolve("@playwright/test/cli"), "test", "--config", path.join(dir, "playwright.config.cjs")], { cwd: dir, reject: false, timeout: 90_000, env: { ...process.env, PW_BASE_URL: base, TM_BASE_URL: base } });
  const json = JSON.parse(fs.readFileSync(report, "utf8"));
  const results = json.suites.flatMap((s: any) => s.specs ?? []).flatMap((s: any) => s.tests).flatMap((x: any) => x.results);
  return { exitCode: run.exitCode, status: results[0]?.status, error: String(results[0]?.error?.message ?? "") };
}

test("real browser: a type=button submit with a JavaScript handler is clicked (not the look-alike mode toggle)", async (t) => {
  const html = `<!doctype html><title>Login</title><nav><button type="button" data-testid="auth-mode-login-btn" onclick="document.getElementById('r').textContent='mode toggled'">Sign In</button></nav>
    <main><form onsubmit="return false"><input type="email" data-testid="auth-email-input"><input type="password" data-testid="auth-password-input"><button type="button" data-testid="auth-submit-btn" onclick="document.getElementById('r').textContent='Submitted via handler'">Sign In</button></form><p id="r"></p></main>`;
  const r = await runGenerated(t, html, [{ kind: "expect-text", text: "Submitted via handler" }]);
  assert.equal(r.status, "passed", r.error.slice(0, 600));
});

test("real browser: a page with no submit control fails at run time with an observed resolution failure", async (t) => {
  const r = await runGenerated(t, `<!doctype html><title>Login</title><main><input type="email"><input type="password"><p>No submit control here</p></main>`, []);
  assert.equal(r.status, "failed");
  assert.match(r.error, /LOCATOR_RESOLUTION_FAILED|waitFor|resolve/i);
  assert.doesNotMatch(r.error, /GENERATED_LOCATOR_MISSING/);
});
