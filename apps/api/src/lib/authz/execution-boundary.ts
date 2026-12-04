import fs from "node:fs/promises";
import path from "node:path";

export type HumanProjectRole = "owner" | "admin" | "member" | "viewer";
export type ExecutionProject = { ownerId: string; orgId: string | null };

/** Organization viewers are read-only; the other active organization roles may execute. */
export function canUserExecuteProject(
  userId: string,
  project: ExecutionProject,
  organizationRole: HumanProjectRole | null,
): boolean {
  if (project.ownerId === userId) return true;
  if (!project.orgId) return false;
  return organizationRole === "owner" || organizationRole === "admin" || organizationRole === "member";
}

export function suiteBelongsToProject(
  suite: { projectId: string } | null | undefined,
  projectId: string,
): boolean {
  return !!suite && suite.projectId === projectId;
}

export function generatedSuiteBelongsToProject(
  suiteId: string | undefined,
  adapterId: string,
  projectOwnerId: string,
): boolean {
  return suiteId === `${adapterId}-${projectOwnerId}`;
}

export class UnsafeExecutionPathError extends Error {
  readonly code = "INVALID_TEST_PATH";

  constructor(message = "Selected test path must stay within the authorized project workspace") {
    super(message);
    this.name = "UnsafeExecutionPathError";
  }
}

function decodedForms(value: string): string[] {
  const forms = [value];
  let current = value;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      forms.push(decoded);
      current = decoded;
    } catch {
      break;
    }
  }
  return forms;
}

/** Reject client path forms that could be interpreted outside a later authorized root. */
export function assertSafeExecutionPath(value: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new UnsafeExecutionPathError("Selected test path is empty");
  }

  for (const form of decodedForms(value)) {
    if (form.includes("\0")) throw new UnsafeExecutionPathError();
    const posix = form.replace(/\\/g, "/");
    if (
      path.isAbsolute(form) ||
      path.posix.isAbsolute(posix) ||
      path.win32.isAbsolute(form) ||
      /^[A-Za-z]:/.test(form)
    ) {
      throw new UnsafeExecutionPathError("Absolute test paths are not accepted from clients");
    }
    if (posix.split("/").some((segment) => segment === "..")) {
      throw new UnsafeExecutionPathError("Test path traversal is not allowed");
    }
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Return only existing directory roots that remain inside an authorized storage anchor after
 * resolving symlinks. A database rootRel is trusted only after this filesystem check.
 */
export async function authorizedExistingDirectories(
  anchors: string[],
  candidates: string[],
): Promise<string[]> {
  const anchorReals = (
    await Promise.all(anchors.map(async (anchor) => fs.realpath(path.resolve(anchor)).catch(() => null)))
  ).filter((value): value is string => !!value);
  if (!anchorReals.length) return [];

  const resolved: string[] = [];
  for (const candidate of candidates) {
    const absolute = path.resolve(candidate);
    const real = await fs.realpath(absolute).catch(() => null);
    if (!real || !anchorReals.some((anchor) => isWithin(anchor, real))) continue;
    const stat = await fs.stat(real).catch(() => null);
    if (stat?.isDirectory() && !resolved.includes(real)) resolved.push(real);
  }
  return resolved;
}

/** Verify that a run-all/source-copy tree has no symlink whose target leaves that tree. */
export async function assertNoEscapingSymlinks(root: string): Promise<void> {
  const realRoot = await fs.realpath(path.resolve(root));
  const stack = [realRoot];
  while (stack.length) {
    const directory = stack.pop()!;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await fs.realpath(candidate).catch(() => null);
        if (!target || !isWithin(realRoot, target)) {
          throw new UnsafeExecutionPathError("A selected test directory contains an escaping symlink");
        }
      } else if (entry.isDirectory()) {
        stack.push(candidate);
      }
    }
  }
}

/** Resolve an existing file inside one of the authorized roots, rejecting symlink escapes. */
export async function resolveExistingExecutionFile(
  roots: string[],
  clientPath: string,
): Promise<string | null> {
  assertSafeExecutionPath(clientPath);
  const relativePath = clientPath.replace(/\\/g, path.sep).replace(/\//g, path.sep);

  for (const root of roots) {
    const absoluteRoot = path.resolve(root);
    const realRoot = await fs.realpath(absoluteRoot).catch(() => null);
    if (!realRoot) continue;
    const candidate = path.resolve(absoluteRoot, relativePath);
    if (!isWithin(absoluteRoot, candidate)) continue;
    const realCandidate = await fs.realpath(candidate).catch(() => null);
    if (!realCandidate || !isWithin(realRoot, realCandidate)) continue;
    const stat = await fs.stat(realCandidate).catch(() => null);
    if (stat?.isFile()) return realCandidate;
  }
  return null;
}

/** Build a copy destination without following a directory symlink outside the authorized root. */
export async function prepareExecutionCopyDestination(root: string, clientPath: string): Promise<string> {
  assertSafeExecutionPath(clientPath);
  const absoluteRoot = path.resolve(root);
  await fs.mkdir(absoluteRoot, { recursive: true });
  const realRoot = await fs.realpath(absoluteRoot);
  const posix = clientPath.replace(/\\/g, "/");
  const segments = posix.split("/").filter(Boolean);
  const filename = segments.pop();
  if (!filename) throw new UnsafeExecutionPathError("Selected test path is empty");

  let current = realRoot;
  for (const segment of segments) {
    const next = path.join(current, segment);
    const entry = await fs.lstat(next).catch(() => null);
    if (!entry) await fs.mkdir(next);
    const realNext = await fs.realpath(next);
    const stat = await fs.stat(realNext);
    if (!stat.isDirectory() || !isWithin(realRoot, realNext)) throw new UnsafeExecutionPathError();
    current = realNext;
  }

  const destination = path.join(current, filename);
  if (!isWithin(realRoot, destination)) throw new UnsafeExecutionPathError();
  return destination;
}
