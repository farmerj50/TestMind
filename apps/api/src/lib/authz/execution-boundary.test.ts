import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertNoEscapingSymlinks,
  assertSafeExecutionPath,
  authorizedExistingDirectories,
  canUserExecuteProject,
  generatedSuiteBelongsToProject,
  prepareExecutionCopyDestination,
  resolveExistingExecutionFile,
  suiteBelongsToProject,
  UnsafeExecutionPathError,
} from "./execution-boundary.js";

test("project owner and executing organization roles are admitted; viewer and outsiders are denied", () => {
  const userProject = { ownerId: "owner", orgId: null };
  assert.equal(canUserExecuteProject("owner", userProject, null), true);
  assert.equal(canUserExecuteProject("other", userProject, "admin"), false, "an org role cannot grant access to a user-owned project");

  const orgProject = { ownerId: "owner", orgId: "org-1" };
  assert.equal(canUserExecuteProject("owner", orgProject, null), true);
  assert.equal(canUserExecuteProject("org-owner", orgProject, "owner"), true);
  assert.equal(canUserExecuteProject("admin", orgProject, "admin"), true);
  assert.equal(canUserExecuteProject("member", orgProject, "member"), true);
  assert.equal(canUserExecuteProject("viewer", orgProject, "viewer"), false);
  assert.equal(canUserExecuteProject("outsider", orgProject, null), false);
});

test("suite selection requires an existing suite bound to the requested project", () => {
  assert.equal(suiteBelongsToProject({ projectId: "project-a" }, "project-a"), true);
  assert.equal(suiteBelongsToProject({ projectId: "project-b" }, "project-a"), false);
  assert.equal(suiteBelongsToProject(null, "project-a"), false);
  assert.equal(suiteBelongsToProject(undefined, "project-a"), false);
  assert.equal(generatedSuiteBelongsToProject("playwright-ts-owner-a", "playwright-ts", "owner-a"), true);
  assert.equal(generatedSuiteBelongsToProject("playwright-ts-owner-b", "playwright-ts", "owner-a"), false);
  assert.equal(generatedSuiteBelongsToProject("playwright-ts", "playwright-ts", "owner-a"), false);
});

test("absolute, traversal, encoded traversal, and mixed-separator client paths are rejected", () => {
  const rejected = [
    "/etc/passwd",
    "C:\\Windows\\system.ini",
    "\\\\server\\share\\test.spec.ts",
    "../foreign/test.spec.ts",
    "nested/../../foreign/test.spec.ts",
    "nested\\..\\foreign\\test.spec.ts",
    "%2e%2e%2fforeign%2ftest.spec.ts",
    "%252e%252e%252fforeign%252ftest.spec.ts",
    "%2fetc%2fpasswd",
  ];
  for (const candidate of rejected) {
    assert.throws(() => assertSafeExecutionPath(candidate), UnsafeExecutionPathError, candidate);
  }
  assert.doesNotThrow(() => assertSafeExecutionPath("nested/deeper/example.spec.ts"));
  assert.doesNotThrow(() => assertSafeExecutionPath("features\\checkout\\purchase.feature"));
});

test("suite file resolution stays inside the authorized suite and supports nested files", async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "tm-execution-boundary-"));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const curated = path.join(scratch, "curated");
  const own = path.join(curated, "project-own", "suite-a");
  const foreign = path.join(curated, "project-foreign", "suite-b");
  await fs.mkdir(path.join(own, "nested", "deeper"), { recursive: true });
  await fs.mkdir(path.join(foreign, "nested", "deeper"), { recursive: true });
  await fs.writeFile(path.join(own, "nested", "deeper", "same.spec.ts"), "// own");
  await fs.writeFile(path.join(foreign, "nested", "deeper", "same.spec.ts"), "// foreign");

  const roots = await authorizedExistingDirectories([curated], [own]);
  assert.deepEqual(roots, [await fs.realpath(own)]);
  assert.equal(
    await resolveExistingExecutionFile(roots, "nested/deeper/same.spec.ts"),
    await fs.realpath(path.join(own, "nested", "deeper", "same.spec.ts")),
  );
  assert.equal(await resolveExistingExecutionFile(roots, "missing.spec.ts"), null);
  assert.equal(
    await resolveExistingExecutionFile(roots, "same.spec.ts"),
    null,
    "a basename is not silently substituted from another directory or suite",
  );
});

test("foreign suite roots and roots outside the curated anchor are not authorized", async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "tm-suite-binding-"));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const curated = path.join(scratch, "curated");
  const own = path.join(curated, "project-own", "suite-a");
  const outside = path.join(scratch, "outside-suite");
  await fs.mkdir(own, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(own, "allowed.spec.ts"), "// allowed");
  await fs.writeFile(path.join(outside, "blocked.spec.ts"), "// blocked");

  const roots = await authorizedExistingDirectories([curated], [own, outside]);
  assert.deepEqual(roots, [await fs.realpath(own)]);
  assert.equal(await resolveExistingExecutionFile(roots, "blocked.spec.ts"), null);
  assert.ok(await resolveExistingExecutionFile(roots, "allowed.spec.ts"));
});

test("symlink and junction escapes are rejected for reads and copy destinations", async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "tm-symlink-boundary-"));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  const outside = path.join(scratch, "outside");
  await fs.mkdir(root);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "escape.spec.ts"), "// outside");
  const link = path.join(root, "linked");
  await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

  assert.equal(await resolveExistingExecutionFile([root], "linked/escape.spec.ts"), null);
  assert.deepEqual(await authorizedExistingDirectories([root], [link]), []);
  await assert.rejects(() => assertNoEscapingSymlinks(root), UnsafeExecutionPathError);
  await assert.rejects(
    () => prepareExecutionCopyDestination(root, "linked/copied.spec.ts"),
    UnsafeExecutionPathError,
  );
});
