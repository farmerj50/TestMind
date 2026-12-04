// Form-field and button resolution in generated specs:
//  - a field step whose selector is not in the locator store is resolved at run time from the
//    identifier the planner observed (test id, name, id, aria-label, placeholder) - never a
//    failure baked in at generation time;
//  - resolved button clicks search the whole page, and landmark-scoped lookups fall back to the
//    page when the landmark is absent (Bes has no <nav> or <main>).
// Browser tests run generated specs with the real Playwright runner against LOCAL fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { execa } from "execa";
import { emitSpecFile, fieldControlCandidates, fieldIdentifierTokens } from "./generator.js";

const require = createRequire(import.meta.url);

test("field identifiers are taken from the planner's selector forms, including non-CSS '#Your name'", () => {
  assert.deepEqual(fieldIdentifierTokens("[name='forgot-email-input'], #forgot-email-input"), ["forgot-email-input"]);
  assert.deepEqual(fieldIdentifierTokens("[name='Your name'], #Your name"), ["Your name"]);
  assert.deepEqual(fieldIdentifierTokens('[data-testid="auth-email-input"]'), ["auth-email-input"]);
  assert.deepEqual(fieldIdentifierTokens("div.form > .x"), [], "nothing identifiable");
  const c = fieldControlCandidates({ pages: { "/forgot-password": { fields: { "data-testid-forgot-email-input": '[data-testid="forgot-email-input"]' } } } } as any, "/forgot-password", "[name='forgot-email-input'], #forgot-email-input");
  assert.equal(c[0], '[data-testid="forgot-email-input"]', "a recorded field carrying the identifier comes first");
  assert.ok(c.includes('[placeholder="forgot-email-input"]') && c.includes('[aria-label="forgot-email-input"]') && c.includes('[name="forgot-email-input"]'));
  assert.deepEqual(fieldControlCandidates({ pages: {} } as any, "/register", "[name='Your name'], #Your name").filter((x) => /placeholder/.test(x)), ['[placeholder="Your name"]']);
});

test("emission: identifiable fields and resolved buttons never get a baked failure or a navigation-only scope", () => {
  const store = { pages: { "/forgot-password": { buttons: { "data-testid-forgot-submit-btn": '[data-testid="forgot-submit-btn"]' } } } };
  const spec = emitSpecFile("/forgot-password", [{ id: "t", name: "Form submits – /forgot-password", group: { page: "/forgot-password" }, steps: [
    { kind: "goto", url: "/forgot-password" },
    { kind: "fill", selector: "[name='forgot-email-input'], #forgot-email-input", value: "qa@example.test" },
    { kind: "click", selector: '[data-testid="forgot-submit-btn"]' },
  ] }] as any, { locatorStore: store, baseUrl: "http://127.0.0.1:1" });
  const body = spec.slice(spec.indexOf('test("Form submits'));
  assert.ok(!body.includes("GENERATED_LOCATOR_MISSING"));
  assert.doesNotMatch(body, /region: "navigation"/, "a form button is not looked up only inside navigation");
  // A field step with nothing identifiable still fails loudly (no silent no-op).
  const opaque = emitSpecFile("/x", [{ id: "u", name: "Fill opaque", group: { page: "/x" }, steps: [{ kind: "goto", url: "/x" }, { kind: "fill", selector: "div.form > .x", value: "v" }] }] as any, { locatorStore: store, baseUrl: "http://127.0.0.1:1" });
  assert.match(opaque, /GENERATED_LOCATOR_MISSING/);
});

async function runSpec(t: any, pagePath: string, html: string, steps: any[], store: unknown) {
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(html); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tm-gen-fields-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "page.spec.ts"), emitSpecFile(pagePath, [{ id: "t", name: "Generated form test", group: { page: pagePath }, steps }] as any, { locatorStore: store, baseUrl: base }));
  const report = path.join(dir, "report.json");
  fs.writeFileSync(path.join(dir, "playwright.config.cjs"), `module.exports = { testDir: '.', timeout: 30000, workers: 1, retries: 0, reporter: [['json', { outputFile: ${JSON.stringify(report)} }]], use: { baseURL: ${JSON.stringify(base)}, headless: true, trace: 'off', screenshot: 'off' } };`);
  await execa(process.execPath, [require.resolve("@playwright/test/cli"), "test", "--config", path.join(dir, "playwright.config.cjs")], { cwd: dir, reject: false, timeout: 90_000, env: { ...process.env, PW_BASE_URL: base, TM_BASE_URL: base } });
  const json = JSON.parse(fs.readFileSync(report, "utf8"));
  const result = json.suites.flatMap((s: any) => s.specs ?? []).flatMap((s: any) => s.tests).flatMap((x: any) => x.results)[0];
  return { status: result?.status, error: String(result?.error?.message ?? "") };
}

// Bes-shaped pages: no <nav>/<main> landmarks; fields identified by test id / aria-label / placeholder;
// type="button" controls with JavaScript handlers. Handlers echo what they received.
const forgotHtml = `<!doctype html><title>Reset</title><div class="screen">
  <input type="email" data-testid="forgot-email-input" aria-label="forgot-email-input" placeholder="you@example.com">
  <button type="button" data-testid="forgot-submit-btn" onclick="document.getElementById('r').textContent='Reset requested for ' + document.querySelector('[data-testid=forgot-email-input]').value">Send reset code</button>
  <p id="r"></p></div>`;

test("real browser: field resolved by its observed identifier and a store-resolved button clicked on a page without landmarks", async (t) => {
  const store = { pages: { "/forgot-password": { buttons: { "data-testid-forgot-submit-btn": '[data-testid="forgot-submit-btn"]' } } } };
  const r = await runSpec(t, "/forgot-password", forgotHtml, [
    { kind: "goto", url: "/forgot-password" },
    { kind: "fill", selector: "[name='forgot-email-input'], #forgot-email-input", value: "qa@example.test" },
    { kind: "click", selector: '[data-testid="forgot-submit-btn"]' },
    { kind: "expect-text", text: "Reset requested for qa@example.test" },
  ], store);
  assert.equal(r.status, "passed", r.error.slice(0, 700));
});

test("real browser: a placeholder-only field ('Your name', no name/id) is filled; store field in a landmark-less page resolves", async (t) => {
  const html = `<!doctype html><title>Register</title><div>
    <input placeholder="Your name"><input type="email" data-testid="auth-email-input">
    <button type="button" data-testid="auth-submit-btn" onclick="document.getElementById('r').textContent='Hello ' + document.querySelector('[placeholder=&quot;Your name&quot;]').value + ' / ' + document.querySelector('[data-testid=auth-email-input]').value">Continue</button>
    <p id="r"></p></div>`;
  const store = { pages: { "/register": { fields: { "auth-email-input": '[data-testid="auth-email-input"]' }, buttons: { "data-testid-auth-submit-btn": '[data-testid="auth-submit-btn"]' } } } };
  const r = await runSpec(t, "/register", html, [
    { kind: "goto", url: "/register" },
    { kind: "fill", selector: "[name='Your name'], #Your name", value: "Ada" },
    { kind: "fill", selector: "auth-email-input", value: "ada@example.test" },
    { kind: "click", selector: "button[type='submit'], input[type='submit']" },
    { kind: "expect-text", text: "Hello Ada / ada@example.test" },
  ], store);
  assert.equal(r.status, "passed", r.error.slice(0, 700));
});

test("real browser: a field that is genuinely absent fails at run time (observed), not at generation", async (t) => {
  const r = await runSpec(t, "/forgot-password", `<!doctype html><title>Reset</title><p>No form</p>`, [
    { kind: "goto", url: "/forgot-password" },
    { kind: "fill", selector: "[name='forgot-email-input'], #forgot-email-input", value: "qa@example.test" },
  ], { pages: {} });
  assert.equal(r.status, "failed");
  assert.match(r.error, /LOCATOR_RESOLUTION_FAILED/);
  assert.doesNotMatch(r.error, /GENERATED_LOCATOR_MISSING/);
});
