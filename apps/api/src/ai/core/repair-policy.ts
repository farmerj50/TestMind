import { createTwoFilesPatch } from "diff";
import ts from "typescript";
import { DEFAULT_FRAMEWORK_ID } from "@testmind/core/framework";
import type { HealOperation, HealPrompt } from "../../runner/llm.js";
import type { AiExecutionContext } from "./types.js";

const INFRA_ERROR_PATTERNS = [
  /net::/i,
  /disconnected/i,
  /chrome.*not reachable/i,
  /connection refused/i,
  /socket hang up/i,
] as const;

const FORBIDDEN_IMPORT_MODULES = [
  "child_process",
  "node:child_process",
  "fs",
  "node:fs",
  "net",
  "node:net",
  "http",
  "node:http",
  "https",
  "node:https",
  "tls",
  "node:tls",
  "dgram",
  "node:dgram",
  "worker_threads",
  "node:worker_threads",
] as const;

const FORBIDDEN_RUNTIME_PATTERNS: RegExp[] = [
  /\beval\s*\(/i,
  /\bnew\s+Function\s*\(/i,
  /\bfetch\s*\(/i,
  /\bXMLHttpRequest\b/i,
] as const;

export type HealFixType =
  | "fallback"
  | "rule_fixed"
  | "llm_patch_fixed"
  | "llm_rejected_policy"
  | "none";

export type RepairFailureClass =
  | "missing_text_assertion"
  | "strict_mode_locator"
  | "navigation_timeout"
  | "pathname_mismatch"
  | "identity_mismatch"
  | "url_assertion"
  | "locator_resolution_failed"
  | "missing_locator_comment"
  | "login_selector_timeout"
  | "css_selector_parse_error"
  | "role_locator_missing"
  | "unknown";

type PatchLimits = {
  maxChangedLines: number;
  maxBytesDelta: number;
};

type PatchOperationLimits = {
  maxOps: number;
  maxText: number;
};

function parseImportModules(spec: string): string[] {
  const out: string[] = [];
  const importRe = /^\s*import[\s\S]*?from\s+["']([^"']+)["'];?\s*$/gm;
  const sideEffectImportRe = /^\s*import\s+["']([^"']+)["'];?\s*$/gm;
  let match: RegExpExecArray | null = null;
  while ((match = importRe.exec(spec))) out.push(match[1]);
  while ((match = sideEffectImportRe.exec(spec))) out.push(match[1]);
  return out;
}

function extractInlineTestTitles(spec: string): string[] {
  const titles: string[] = [];
  const testRe = /\btest(?:\.(?:only|skip|fixme))?\(\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/gm;
  let match: RegExpExecArray | null = null;
  while ((match = testRe.exec(spec))) {
    titles.push(match[2]);
  }
  return titles.sort();
}

function changedLineCount(before: string, after: string): number {
  const patch = createTwoFilesPatch("before.ts", "after.ts", before, after);
  return patch
    .split("\n")
    .filter((line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"))
    .length;
}

export function containsNavTimeout(msg?: string | null) {
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return lower.includes("page.goto") && lower.includes("timeout");
}

export function containsStrictMode(msg?: string | null) {
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return (
    lower.includes("strict mode") ||
    lower.includes("resolved to") ||
    lower.includes("matches 2 elements")
  );
}

export function isInfraError(msg?: string | null) {
  if (!msg) return false;
  return INFRA_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

export function classifyFailureContext(input: {
  message?: string | null;
  specContent?: string;
  stdout?: string;
  stderr?: string;
  testTitle?: string | null;
}): RepairFailureClass[] {
  const message = `${input.message || ""}\n${input.stderr || ""}\n${input.stdout || ""}`;
  const classes = new Set<RepairFailureClass>();
  if (containsNavTimeout(message)) classes.add("navigation_timeout");
  if (/Expected pathname (?:to start with )?.* but saw /i.test(message)) {
    classes.add("pathname_mismatch");
  }
  if (/IDENTITY_MISMATCH|Identity mismatch before locator resolution/i.test(message)) {
    classes.add("identity_mismatch");
  }
  if (containsStrictMode(message)) classes.add("strict_mode_locator");
  if (/LOCATOR_RESOLUTION_FAILED/i.test(message)) {
    classes.add("locator_resolution_failed");
  }
  if (/Unexpected token .*parsing css selector/i.test(message)) classes.add("css_selector_parse_error");
  if (/toHaveURL|waiting for navigation|url mismatch/i.test(message)) classes.add("url_assertion");
  if (/getByText\(/i.test(message) && /(not found|not visible|Timeout)/i.test(message)) {
    classes.add("missing_text_assertion");
  }
  if (/getByRole\(/i.test(message) && /(not found|not visible|Timeout)/i.test(message)) {
    classes.add("role_locator_missing");
  }
  // Only classify as login_selector_timeout when the failure message itself
  // mentions login selectors, OR when the spec has login patterns AND the
  // failing test title is clearly login-related. Checking specContent alone
  // is too broad — it fires for every test in a spec that happens to share
  // a sharedLogin helper, even when the failure is unrelated (e.g. getByText).
  const loginInMessage = /usernameSelector|passwordSelector|sharedLogin|Email Address|input\[type="email"\]|input\[name="email"\]/i.test(message);
  const loginInSpec = /usernameSelector|passwordSelector|sharedLogin/i.test(input.specContent || "");
  // Whole-word match only, and deliberately excludes bare "password"/"email" - those match
  // plenty of non-login pages by page-name coincidence (forgot-password, reset-password,
  // change-email, verify-email), which was misclassifying those failures as
  // login_selector_timeout and routing them into tryLoginSelectorRepair (a fix for the
  // *shared login helper*, unrelated to the actual failing page) before anything else got
  // a real chance at the real problem. Confirmed live: "Form submits – /forgot-password"
  // matched on "password" alone.
  const loginRelatedTitle = /\b(log[ -]?in|sign[ -]?in|auth)\b/i.test(input.testTitle || "");
  if (loginInMessage || (loginInSpec && loginRelatedTitle)) {
    classes.add("login_selector_timeout");
  }
  if (/\/\/ Missing locator .* add it to shared locators and rerun generation\./i.test(input.specContent || "")) {
    classes.add("missing_locator_comment");
  }
  if (classes.size === 0) classes.add("unknown");
  return [...classes];
}

// ── Repairability: decide BEFORE any repair whether editing the test is the right fix ─────────

export type RepairabilityKind =
  | "missing_dependency"   // a local module the test imports is absent (e.g. ./fixtures)
  | "invalid_import"       // a module or export the test relies on does not exist / is not callable
  | "generation_defect"    // the spec itself cannot compile/load (syntax, undefined identifiers)
  | "auth_or_environment"  // the environment failed or rejected the session
  | "locator"              // the page did not match the test's element expectations
  | "product_defect"       // the app answered with a different value than the test asserts
  | "unknown";

export type Repairability = { kind: RepairabilityKind; repairable: boolean; reason: string; modules: string[] };

const NOT_REPAIRABLE_REASON: Record<Exclude<RepairabilityKind, "locator" | "unknown">, string> = {
  missing_dependency: "A module the test imports is missing. Restore it at its source (re-sync the suite from its generated source); editing the test would only hide the missing dependency.",
  invalid_import: "An import does not provide what the test uses. This is a suite/generator defect - the test logic must not be rewritten to work around it.",
  generation_defect: "The spec cannot be loaded (syntax or undefined identifier). Fix the generator or regenerate the spec; escalated for review instead of patching test logic.",
  auth_or_environment: "The environment failed or rejected the session (network, browser, credentials). Not a test defect - fix the environment and re-run.",
  product_defect: "The application returned a different value than the test asserts. Assertions are never rewritten to make a test pass; escalated as a suspected product defect.",
};

/** Classifies a failure for repair routing. Only locator (and unclassified) failures may be patched. */
export function classifyRepairability(message?: string | null): Repairability {
  const msg = String(message ?? "");
  // CommonJS reports the specifier ('./fixtures'); ESM reports the resolved path ('C:\...\qe\fixtures'
  // or '/abs/qe/fixtures' ... imported from ...). Both name a local file, not a package.
  const relMods = [...msg.matchAll(/Cannot find module ['"]((?:\.{1,2}[\\/]|\/|[A-Za-z]:[\\/])[^'"]+)['"]/g)].map((m) => m[1]);
  const preflight = [...msg.matchAll(/imports '(\.{1,2}\/[^']+)'/g)].map((m) => m[1]);
  const mk = (kind: Exclude<RepairabilityKind, "locator" | "unknown">, modules: string[] = []): Repairability => ({ kind, repairable: false, reason: NOT_REPAIRABLE_REASON[kind], modules: [...new Set(modules)] });
  if (relMods.length || /Missing test dependency:/.test(msg) || /ERR_MODULE_NOT_FOUND[\s\S]{0,200}['"]\.{1,2}\//.test(msg)) return mk("missing_dependency", [...relMods, ...preflight]);
  const bare = [...msg.matchAll(/Cannot find (?:module|package) ['"]((?![A-Za-z]:[\\/])[^'"./\\][^'"]*)['"]/g)].map((m) => m[1]);
  if (bare.length || /does not provide an export named|is not exported by|has no exported member|\(0\s*,\s*_?[\w$]+\.[\w$]+\) is not a function/.test(msg)) return mk("invalid_import", bare);
  if (/\bSyntaxError\b|\bReferenceError\b|\bTS\d{4}\b|Unexpected token(?![\s\S]{0,40}parsing css selector)|Error: No tests found/i.test(msg)) return mk("generation_defect");
  if (isInfraError(msg) || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|net::ERR_|browserType\.launch|Executable doesn't exist|Target (?:page, context or browser )?(?:has been )?closed|\b(?:401|403)\b|Unauthorized|Forbidden/i.test(msg)) return mk("auth_or_environment");
  const locatorish = /strict mode violation|resolved to \d+ elements?|waiting for (?:locator|selector|getBy)|element\(s\) not found|locator\.\w+: Timeout|Timeout \d+ms exceeded|not visible|not attached|LOCATOR_RESOLUTION_FAILED/i.test(msg);
  if (locatorish) return { kind: "locator", repairable: true, reason: "Element expectations did not match the page; a locator-only repair may be attempted and must pass verification.", modules: [] };
  if (/Expected[:\s][\s\S]*Received[:\s]/.test(msg)) return mk("product_defect");
  return { kind: "unknown", repairable: true, reason: "Unclassified failure; a bounded repair may be attempted and must pass verification.", modules: [] };
}

/** Public exports of @playwright/test a patch may legitimately re-source a binding to. */
const PLAYWRIGHT_TEST_EXPORTS = new Set([
  "test", "expect", "devices", "chromium", "firefox", "webkit", "request", "selectors", "defineConfig", "mergeTests", "mergeExpects",
  "Page", "Locator", "BrowserContext", "Browser", "APIRequestContext", "APIResponse", "TestInfo", "Request", "Response", "Frame", "FrameLocator", "ElementHandle", "Route", "Download", "ConsoleMessage", "Dialog", "FileChooser", "Keyboard", "Mouse", "PlaywrightTestConfig", "Fixtures",
]);

type ImportBinding = { module: string; imported: string };
function importBindings(source: string): Map<string, ImportBinding> {
  const out = new Map<string, ImportBinding>();
  const file = ts.createSourceFile("imports.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const st of file.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.importClause) continue;
    const module = st.moduleSpecifier.text;
    const c = st.importClause;
    if (c.name) out.set(c.name.text, { module, imported: "default" });
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) out.set(c.namedBindings.name.text, { module, imported: "*" });
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const el of c.namedBindings.elements) out.set(el.name.text, { module, imported: (el.propertyName ?? el.name).text });
  }
  return out;
}

/**
 * A repair may not remove a binding imported from a local module, nor re-source a binding to a
 * different module - unless the new source is @playwright/test AND it really exports that name.
 * (Swapping `import { qe, traceScenario } from './fixtures'` for '@playwright/test' "fixed" a
 * missing-module error by making every binding undefined.)
 */
export function validateImportBindings(before: string, after: string): string | null {
  const was = importBindings(before);
  const now = importBindings(after);
  for (const [name, b] of was) {
    const n = now.get(name);
    const local = b.module.startsWith("./") || b.module.startsWith("../");
    if (!n) {
      if (local) return `Patched spec removed '${name}' imported from local module '${b.module}'; missing dependencies must be restored, not removed.`;
      continue;
    }
    if (n.module === b.module && n.imported === b.imported) continue;
    if (n.module === "@playwright/test" && PLAYWRIGHT_TEST_EXPORTS.has(n.imported)) continue;
    return `Patched spec re-sourced '${name}' from '${b.module}' to '${n.module}'${n.module === "@playwright/test" ? ` which does not export '${n.imported}'` : ""}; import substitution is not an allowed repair.`;
  }
  return null;
}

export function redactSecrets(value: string): string {
  if (!value) return value;
  const redactions: Array<[RegExp, string]> = [
    [/\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
    [/\b(sk-[A-Za-z0-9]{20,})\b/g, "[REDACTED_OPENAI_KEY]"],
    [/\b(Authorization\s*:\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]"],
    [/\b(cookie\s*:\s*)[^;\n]+/gi, "$1[REDACTED]"],
    [/\b(x-api-key\s*:\s*)[^\s"']+/gi, "$1[REDACTED]"],
    [/\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]"],
  ];
  return redactions.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), value);
}

export function stripMarkdownCodeFence(content: string): string {
  const fenced = content.match(/^\s*```[A-Za-z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (!fenced) return content;
  return `${fenced[1].trimEnd()}\n`;
}

function validatePatchedFeature(after: string): string | null {
  if (after.includes("```")) return "Patched feature contains Markdown code fences.";
  const lines = after.split(/\r?\n/);
  let sawFeature = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!sawFeature) {
      if (trimmed.startsWith("@")) continue;
      if (!trimmed.startsWith("Feature:")) {
        return `Patched feature must start with Feature:, got '${trimmed.slice(0, 60)}'.`;
      }
      sawFeature = true;
      continue;
    }
    if (
      trimmed.startsWith("@") ||
      trimmed.startsWith("Rule:") ||
      trimmed.startsWith("Background:") ||
      trimmed.startsWith("Scenario:") ||
      trimmed.startsWith("Scenario Outline:") ||
      trimmed.startsWith("Examples:") ||
      trimmed.startsWith("As a ") ||
      trimmed.startsWith("I want to ") ||
      trimmed.startsWith("So that ")
    ) {
      continue;
    }
    if (/^(Given|When|Then|And|But)\s+/.test(trimmed)) {
      if (/\bwithin\s+\d+ms\b/i.test(trimmed)) {
        return `Patched feature added unsupported timeout syntax: '${trimmed}'.`;
      }
      const supportedPrefixes = [
        "I navigate to ",
        "I click ",
        "I fill ",
        "I upload ",
        "I should see text ",
        "I should see element ",
      ];
      const remainder = trimmed.replace(/^(Given|When|Then|And|But)\s+/, "");
      if (!supportedPrefixes.some((prefix) => remainder.startsWith(prefix))) {
        return `Patched feature added unsupported step text: '${trimmed}'.`;
      }
      continue;
    }
    if (trimmed === '"""' || trimmed.startsWith("|")) continue;
    return `Patched feature contains unsupported Gherkin line: '${trimmed}'.`;
  }

  if (!sawFeature) return "Patched feature is missing a Feature: header.";
  return null;
}

/**
 * Extracts the quoted text/pattern from a failure message's "Locator: <expr>" line, e.g.
 * "Locator: getByText('JusticePath — Accessible Legal Help')" ->
 * "JusticePath — Accessible Legal Help". Returns null when the message doesn't have this
 * shape (most failure types don't - timeouts, navigation errors, etc.).
 *
 * Deliberately extracts just the quoted content, not the whole `getByText(...)` expression:
 * Playwright's runtime error shows the RESOLVED locator, but generated specs often route
 * through a variable (`getByText(rawText)`) rather than an inline literal - the quoted text
 * itself is what's actually guaranteed to appear verbatim in the source (e.g.
 * `const rawText = "...";`), not the call expression around it.
 */
function extractFailingLocatorExpression(message?: string | null): string | null {
  if (!message) return null;
  const match = message.match(/Locator:\s*(.+)/);
  const expr = match?.[1]?.trim();
  if (!expr) return null;
  const quoted = expr.match(/['"`]([^'"`]+)['"`]/);
  return quoted?.[1] || expr;
}

export function validateAssertionIntent(before: string, after: string): string | null {
  // A green rerun is not verification if the repair removed or weakened what the
  // test checks. Locator changes remain eligible; matcher/expectation changes and
  // new control flow that bypasses assertions require review instead of repair.
  const assertionContract = (source: string) => {
    const file = ts.createSourceFile('intent.spec.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const assertions: string[] = [], flow: string[] = [];
    const compact = (node: ts.Node) => node.getText(file).replace(/\s+/g, ' ');
    const declarations = new Map<string, ts.Expression>();
    const collect = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.set(node.name.text, node.initializer); ts.forEachChild(node, collect); };
    collect(file);
    const locatorMethods = new Set(['locator', 'getByRole', 'getByText', 'getByLabel', 'getByTestId', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'frameLocator']);
    const shape = (node: ts.Node, seen = new Set<string>()): string => {
      if (ts.isIdentifier(node) && declarations.has(node.text) && !seen.has(node.text)) return shape(declarations.get(node.text)!, new Set([...seen, node.text]));
      if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression)) {
          const receiver = shape(node.expression.expression, seen), method = node.expression.name.text;
          if ((receiver === 'page' || receiver === '<locator>') && locatorMethods.has(method)) return '<locator>';
          if (receiver === '<locator>' && ['first', 'last', 'nth', 'filter'].includes(method)) return '<locator>';
        }
        return `${shape(node.expression, seen)}(${node.arguments.map(arg => shape(arg, seen)).join(',')})`;
      }
      if (ts.isPropertyAccessExpression(node)) return `${shape(node.expression, seen)}.${node.name.text}`;
      if (ts.isAwaitExpression(node)) return `await(${shape(node.expression, seen)})`;
      return compact(node);
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        let receiver: ts.Expression = node.expression.expression;
        const modifiers: string[] = [];
        while (ts.isPropertyAccessExpression(receiver)) { modifiers.push(receiver.name.text); receiver = receiver.expression; }
        if (ts.isCallExpression(receiver) && /^(expect|expect\.soft|expect\.poll)$/.test(compact(receiver.expression))) {
          assertions.push(JSON.stringify({ matcher: node.expression.name.text, modifiers, expect: compact(receiver.expression), actual: receiver.arguments.map(arg => shape(arg)), args: node.arguments.map(arg => shape(arg)), awaited: ts.isAwaitExpression(node.parent) }));
        }
      }
      if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) flow.push(`${node.kind}:${compact(node.expression)}`);
      if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) flow.push(`${node.kind}:${node.expression ? compact(node.expression) : ''}`);
      if (ts.isCatchClause(node)) flow.push(`catch:${compact(node.block)}`);
      ts.forEachChild(node, visit);
    };
    visit(file); return { assertions, flow };
  };
  const originalIntent = assertionContract(before), patchedIntent = assertionContract(after);
  if (JSON.stringify(originalIntent.assertions) !== JSON.stringify(patchedIntent.assertions)) return 'Patched spec changed required assertions or their expectations.';
  if (originalIntent.assertions.length && JSON.stringify(originalIntent.flow) !== JSON.stringify(patchedIntent.flow)) return 'Patched spec changed assertion control flow; manual review is required.';

  return null;
}

export function validatePatchedSpec(
  before: string,
  after: string,
  adapterId: string = DEFAULT_FRAMEWORK_ID,
  limits: PatchLimits,
  failureMessage?: string | null
): string | null {
  const cleaned = stripMarkdownCodeFence(after);
  if (!cleaned.trim()) return "Patched spec is empty.";
  // Raw Markdown fences can still parse as tagged-template syntax in TS/JS and
  // then fail only at runtime (`"" is not a function`). Reject them up front.
  if (cleaned.includes("```")) return "Patched spec contains Markdown code fences.";

  const byteDelta = Math.abs(Buffer.byteLength(cleaned, "utf8") - Buffer.byteLength(before, "utf8"));
  if (byteDelta > limits.maxBytesDelta) {
    return `Patched spec changed too much content (${byteDelta} bytes).`;
  }

  const changedLines = changedLineCount(before, cleaned);
  if (changedLines > limits.maxChangedLines) {
    return `Patched spec changed too many lines (${changedLines}).`;
  }

  // Catches a real, observed LLM failure mode: the model edits something that LOOKS
  // related to the failure (e.g. a test.step's human-readable title) while leaving the
  // actual locator expression that caused the failure completely untouched, then reports
  // success. If the failure message names a specific locator and that exact expression is
  // present, unchanged, in both the original and patched spec, the patch provably didn't
  // touch the code responsible for the failure - reject it rather than accept a fix that's
  // guaranteed to fail identically on rerun.
  const failingLocatorText = extractFailingLocatorExpression(failureMessage);
  if (failingLocatorText && before.includes(failingLocatorText) && cleaned.includes(failingLocatorText)) {
    return `Patched spec still references the exact failing locator text, unchanged: "${failingLocatorText}"`;
  }

  if (adapterId === "cucumber-js") {
    return validatePatchedFeature(cleaned);
  }

  const syntax = ts.transpileModule(cleaned, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
    fileName: "patched.spec.ts",
  });
  if (syntax.diagnostics && syntax.diagnostics.length > 0) {
    const first = syntax.diagnostics[0];
    return `Patched spec has TypeScript syntax errors: ${ts.flattenDiagnosticMessageText(first.messageText, "\n")}`;
  }
  const parsed = ts.createSourceFile("patched.spec.ts", cleaned, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const intentError = validateAssertionIntent(before, cleaned);
  if (intentError) return intentError;

  const bindingError = validateImportBindings(before, cleaned);
  if (bindingError) return bindingError;

  const beforeTitles = extractInlineTestTitles(before);
  const afterTitles = extractInlineTestTitles(cleaned);
  if (beforeTitles.join("\n") !== afterTitles.join("\n")) {
    return "Patched spec changed test titles, which is not allowed.";
  }

  const beforeImports = new Set(parseImportModules(before));
  const afterImports = new Set(parseImportModules(cleaned));
  for (const moduleName of afterImports) {
    if (FORBIDDEN_IMPORT_MODULES.includes(moduleName as (typeof FORBIDDEN_IMPORT_MODULES)[number])) {
      return `Patched spec imports forbidden module: ${moduleName}`;
    }
    if (!beforeImports.has(moduleName) && moduleName !== "@playwright/test") {
      return `Patched spec introduced new import module: ${moduleName}`;
    }
  }

  for (const pattern of FORBIDDEN_RUNTIME_PATTERNS) {
    if (pattern.test(cleaned)) {
      return `Patched spec contains forbidden runtime pattern: ${pattern}`;
    }
  }

  let astError: string | null = null;
  const visit = (node: ts.Node) => {
    if (astError) return;
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        astError = "Patched spec uses dynamic import(), which is not allowed.";
        return;
      }
      if (ts.isIdentifier(node.expression)) {
        if (node.expression.text === "eval") {
          astError = "Patched spec uses eval(), which is not allowed.";
          return;
        }
        if (node.expression.text === "fetch") {
          astError = "Patched spec uses fetch(), which is not allowed.";
          return;
        }
        if (node.expression.text === "require") {
          const firstArg = node.arguments[0];
          if (firstArg && ts.isStringLiteralLike(firstArg)) {
            const moduleName = firstArg.text;
            if (FORBIDDEN_IMPORT_MODULES.includes(moduleName as (typeof FORBIDDEN_IMPORT_MODULES)[number])) {
              astError = `Patched spec requires forbidden module: ${moduleName}`;
              return;
            }
          }
        }
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      astError = "Patched spec uses new Function(), which is not allowed.";
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  if (astError) return astError;

  return null;
}

export function validateHealOperations(
  operations: HealOperation[],
  limits: PatchOperationLimits
): string | null {
  if (!Array.isArray(operations) || !operations.length) {
    return "Patch operations are empty.";
  }
  if (operations.length > limits.maxOps) {
    return `Too many patch operations (${operations.length}).`;
  }
  for (const [index, op] of operations.entries()) {
    if (!op || typeof op !== "object" || typeof (op as any).type !== "string") {
      return `Invalid patch operation at index ${index}.`;
    }
    if (op.type === "replace_literal") {
      if (!op.find || !op.replace) return `replace_literal requires find/replace at index ${index}.`;
      if (op.find.length > limits.maxText || op.replace.length > limits.maxText) {
        return `replace_literal payload too large at index ${index}.`;
      }
      continue;
    }
    if (op.type === "insert_after_literal") {
      if (!op.find || !op.insert) return `insert_after_literal requires find/insert at index ${index}.`;
      if (op.find.length > limits.maxText || op.insert.length > limits.maxText) {
        return `insert_after_literal payload too large at index ${index}.`;
      }
      continue;
    }
    if (op.type === "replace_regex_once") {
      if (!op.pattern || !op.replace) return `replace_regex_once requires pattern/replace at index ${index}.`;
      if (op.pattern.length > limits.maxText || op.replace.length > limits.maxText) {
        return `replace_regex_once payload too large at index ${index}.`;
      }
      const flags = op.flags ?? "";
      if (!/^[dgimsuvy]*$/i.test(flags)) {
        return `replace_regex_once has invalid flags at index ${index}.`;
      }
      continue;
    }
    return `Unsupported operation type '${(op as any).type}' at index ${index}.`;
  }
  return null;
}

export function applyHealOperations(specContent: string, operations: HealOperation[]): string {
  let next = specContent;
  for (const op of operations) {
    if (op.type === "replace_literal") {
      if (!next.includes(op.find)) throw new Error(`replace_literal target not found: ${op.find.slice(0, 80)}`);
      next = next.replace(op.find, op.replace);
      continue;
    }
    if (op.type === "insert_after_literal") {
      const idx = next.indexOf(op.find);
      if (idx === -1) throw new Error(`insert_after_literal target not found: ${op.find.slice(0, 80)}`);
      const offset = idx + op.find.length;
      next = `${next.slice(0, offset)}${op.insert}${next.slice(offset)}`;
      continue;
    }
    if (op.type === "replace_regex_once") {
      const re = new RegExp(op.pattern, op.flags ?? "");
      if (!re.test(next)) throw new Error(`replace_regex_once pattern not found: ${op.pattern}`);
      next = next.replace(re, op.replace);
      continue;
    }
  }
  return next;
}

export function buildHealPromptPayload(projectId: string, context: AiExecutionContext): HealPrompt {
  return {
    projectId,
    specPath: context.repoRelativePath,
    testTitle: context.failure.testTitle ?? null,
    selectedTestSnippet: (context.selectedTestSnippet || "").slice(0, 12000),
    structuredEvidenceSummary: (context.evidence.structuredSummary || "").slice(0, 3000),
    failureMessage: redactSecrets(context.failure.message ?? ""),
    stdout: redactSecrets((context.failure.stdout || "").slice(0, 4000)),
    stderr: redactSecrets((context.failure.stderr || "").slice(0, 4000)),
    specContent: context.specContent ?? "",
    failureClasses: context.evidence.failureClasses,
    reportSnippet: redactSecrets((context.evidence.reportSnippet || "").slice(0, 4000)),
    pageSignalsSnippet: redactSecrets((context.evidence.pageSignalsSnippet || "").slice(0, 4000)),
    errorContextSnippet: redactSecrets((context.evidence.errorContextSnippet || "").slice(0, 3000)),
    artifacts: context.evidence.artifacts.slice(0, 8).map((artifact) => ({
      type: artifact.type,
      path: artifact.path,
      label: artifact.label ?? null,
      excerpt: redactSecrets((artifact.excerpt || "").slice(0, 1200)),
    })),
  };
}

export async function withTimeout<T>(promise: Promise<T>, ms: number) {
  return Promise.race<T>([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`self-heal timeout after ${ms}ms`)), ms)
    ),
  ]);
}
