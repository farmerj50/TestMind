// Generate a real QE suite (production codegen), reproduce the Bes curated-suite state (specs
// without their ./fixtures and ./pages dependencies), synchronize, and prove Playwright can load
// every test. Temp dirs live under apps/api so specs resolve @playwright/test like real suites.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { normalizeApplicationModel, type ApplicationModelPage } from "../lib/application-model.js";
import { buildQePlan } from "../lib/qe-plan.js";
import { generateQeSuite } from "./pipeline/qe-codegen.js";
import { applySuiteSync, dependencyClosure, findMissingLocalImports, localImportSpecifiers, planSuiteSync } from "./suite-sync.js";

const TMP = path.resolve(`.tmp-suite-sync-${process.pid}`);
const SRC = path.join(TMP, "generated");
const DEST = path.join(TMP, "curated");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const AT = "2026-12-01T00:00:00.000Z";
const pg = (route: string, extra: Partial<ApplicationModelPage>): ApplicationModelPage => ({ routeHint: route, forms: [], signature: "s", firstSeenAt: AT, lastSeenAt: AT, lastChangedAt: AT, consecutiveMisses: 0, ...extra });
function writeGeneratedSuite() {
  const store = normalizeApplicationModel({
    pages: {
      "/": pg("/", { access: { state: "public", httpStatus: 200, evidence: "HTTP 200", source: "crawl", observedAt: AT }, observed: { title: "Landing", headings: ["Welcome"], actions: [], fields: [], source: "crawl", observedAt: AT } }),
      "/login": pg("/login", {
        forms: [{ selector: "form", fields: [{ name: "email", type: "email", label: "Email", selector: "#email", required: true }, { name: "password", type: "password", label: "Password", selector: "#password", required: true }] } as any],
        access: { state: "login_page", httpStatus: 200, evidence: "Page presents a password field", source: "crawl", observedAt: AT },
        observed: { title: "Login", headings: ["Sign in"], actions: ["Sign in"], fields: ["email", "password"], controls: [{ label: "Sign in", selector: "button[type=submit]" }], source: "crawl", observedAt: AT },
      }),
      "/contacts": pg("/contacts", { access: { state: "redirected", finalRoute: "/", httpStatus: 200, evidence: "requested /contacts, landed on /", source: "crawl", observedAt: AT } }),
    },
  });
  const plan = buildQePlan({ jobId: "job1", projectId: "p1", baseUrl: "https://app.example.test", store, coverageRoutes: [], failing: [], existingTests: [{ title: "Page loads: /contacts" }], apiTestPaths: [], generatorCases: [], now: AT });
  const suite = generateQeSuite(plan, store, { hasCredentials: false });
  for (const f of suite.files) { const abs = path.join(SRC, f.path); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.content); }
  return suite;
}
const specGlobs = ["**/*.spec.{ts,js,mjs,cjs}"];
const listTests = (dir: string) => {
  const cfg = path.join(TMP, `pw-${path.basename(dir)}.config.mjs`);
  fs.writeFileSync(cfg, `export default { testDir: ${JSON.stringify(dir)}, testMatch: "**/*.spec.ts" };\n`);
  const r = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["playwright", "test", "--config", cfg, "--list"], { encoding: "utf8", timeout: 120_000, shell: process.platform === "win32" });
  return `${r.stdout}\n${r.stderr}`;
};

test("import resolution handles named, side-effect, re-export, require and dynamic imports; ignores packages and comments", () => {
  const src = `import { qe } from './fixtures';\nimport './setup';\nexport { x } from "../shared/x";\nconst a = require('./a');\nawait import("./lazy");\nimport { test } from '@playwright/test';\n// import { nope } from './commented';\n`;
  assert.deepEqual(localImportSpecifiers(src).sort(), ["../shared/x", "./a", "./fixtures", "./lazy", "./setup"]);
});

test("generate -> sync -> Playwright loads every test (reproduces the Bes './fixtures' failure and its fix)", () => {
  const suite = writeGeneratedSuite();
  const specs = suite.files.filter((f) => f.path.endsWith(".spec.ts")).map((f) => f.path);
  assert.ok(specs.length >= 1 && suite.files.some((f) => f.path === "qe/fixtures.ts") && suite.files.some((f) => f.path.startsWith("qe/pages/")));
  const closure = dependencyClosure(SRC, specs.map((s) => path.join(SRC, s)));
  assert.deepEqual(closure.unresolved, [], "the generated source is self-consistent");

  // Bes state: the curated suite received the specs but none of their dependencies.
  for (const s of specs) { fs.mkdirSync(path.dirname(path.join(DEST, s)), { recursive: true }); fs.copyFileSync(path.join(SRC, s), path.join(DEST, s)); }
  const before = listTests(DEST);
  // CommonJS reports './fixtures', ESM the resolved path - both name the missing local module.
  assert.match(before, /Cannot find module '[^']*fixtures'/);
  const missing = findMissingLocalImports(DEST);
  return missing.then(async (m) => {
    assert.ok(m.some((x) => x.specifier === "./fixtures"), "pre-execution check detects the missing dependency");

    const plan = await planSuiteSync({ sourceRoot: SRC, destRoot: DEST, specGlobs, manifestGlobs: ["**/qe/qe-manifest.json"], mode: "addMissing" });
    assert.ok(plan.copy.some((c) => c.rel === "qe/fixtures.ts" && c.role === "dependency"));
    assert.ok(plan.copy.every((c) => c.role !== "spec"), "existing specs are never overwritten in addMissing");
    await applySuiteSync(plan, SRC, DEST);
    assert.deepEqual(await findMissingLocalImports(DEST), []);
    const listed = listTests(DEST);
    assert.doesNotMatch(listed, /Cannot find module|Error:/);
    const total = Number(listed.match(/Total: (\d+) tests?/)?.[1] ?? 0);
    assert.equal(total, suite.tests.length, `Playwright lists every generated test:\n${listed.slice(-600)}`);

    // Repeat sync is idempotent.
    const again = await planSuiteSync({ sourceRoot: SRC, destRoot: DEST, specGlobs, manifestGlobs: ["**/qe/qe-manifest.json"], mode: "addMissing" });
    assert.deepEqual(again.copy, []);
  });
});

test("curated user modifications are preserved unless an overwriting mode is chosen", async () => {
  const spec = fs.readdirSync(path.join(DEST, "qe")).find((f) => f.endsWith(".spec.ts"))!;
  const specAbs = path.join(DEST, "qe", spec);
  const userSpec = fs.readFileSync(specAbs, "utf8") + "\n// user edit\n";
  fs.writeFileSync(specAbs, userSpec);
  const fixtures = path.join(DEST, "qe", "fixtures.ts");
  const userFixtures = fs.readFileSync(fixtures, "utf8") + "\n// user fixture tweak\n";
  fs.writeFileSync(fixtures, userFixtures);

  const add = await planSuiteSync({ sourceRoot: SRC, destRoot: DEST, specGlobs, mode: "addMissing" });
  assert.ok(add.skipped.some((s) => s.rel === `qe/${spec}`));
  assert.ok(add.conflicts.some((c) => c.rel === "qe/fixtures.ts"), "a differing dependency is reported, not overwritten");
  await applySuiteSync(add, SRC, DEST);
  assert.equal(fs.readFileSync(specAbs, "utf8"), userSpec);
  assert.equal(fs.readFileSync(fixtures, "utf8"), userFixtures);

  const overwrite = await planSuiteSync({ sourceRoot: SRC, destRoot: DEST, specGlobs, mode: "overwriteMatches" });
  assert.ok(overwrite.copy.some((c) => c.rel === `qe/${spec}` && c.overwrite));
  assert.ok(overwrite.copy.some((c) => c.rel === "qe/fixtures.ts" && c.overwrite));
});
