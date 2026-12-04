// Run evidence for /v1: Playwright screenshots, traces, videos and run logs of an execution's own
// test runs. Authorization (org + grant + "read" + scope artifacts:read) happens in the route;
// this module enforces the rest:
//   - allowlist: only stdout.txt / stderr.txt and test-results/** images, trace.zip and .webm;
//     hidden paths (.auth, .private-artifacts, ...), symlinks and everything else are invisible;
//   - redaction: logs are redacted for project secrets and credential-shaped text, traces are served
//     only as the sanitized copy (lib/trace-sanitizer), never raw (lib/artifact-service);
//   - bounded: per-kind byte limits checked before and after reading; listing is depth/count capped.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { REPORT_ROOT } from "../../lib/storageRoots.js";
import { artifactIdSafe, downloadableArtifact } from "../../lib/artifact-service.js";

export type ArtifactKind = "screenshot" | "trace" | "video" | "log";
export const ARTIFACT_LIMITS: Record<ArtifactKind, number> = { screenshot: 10 * 1024 * 1024, trace: 32 * 1024 * 1024, video: 32 * 1024 * 1024, log: 5 * 1024 * 1024 };
const MAX_LISTED = 500;
const MAX_DEPTH = 6;
const CONTENT_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webm": "video/webm", ".zip": "application/zip", ".txt": "text/plain; charset=utf-8" };

/** Allowlist. `rel` is a forward-slash path relative to the run directory. */
export function classifyRunFile(rel: string): ArtifactKind | null {
  if (!rel || rel.length > 400 || rel.includes("\\") || rel.includes("\0")) return null;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) return null;
  if (parts.length === 1) return rel === "stdout.txt" || rel === "stderr.txt" ? "log" : null;
  if (parts[0] !== "test-results" || parts.length > MAX_DEPTH + 1) return null;
  const name = parts[parts.length - 1].toLowerCase();
  if (/\.(png|jpe?g)$/.test(name)) return "screenshot";
  if (name === "trace.zip") return "trace";
  if (name.endsWith(".webm")) return "video";
  return null;
}

const runRoot = (runId: string) => path.join(REPORT_ROOT, "runner-logs", runId);
/**
 * Opaque, short, stable id (no path disclosure; fits route-parameter limits). It is only ever
 * resolved by re-listing the allowlist of the execution's own runs, so it cannot address anything
 * that is not listed.
 */
export const artifactIdFor = (runId: string, rel: string) => `a_${createHash("sha256").update(`${runId}\n${rel}`).digest("base64url").slice(0, 32)}`;

export type ArtifactEntry = { id: string; runId: string; kind: ArtifactKind; name: string; sizeBytes: number; contentType: string; downloadable: boolean };

/** Lists allowlisted evidence files of the given (already authorized) runs. */
export async function listRunArtifacts(runIds: string[]): Promise<{ artifacts: ArtifactEntry[]; truncated: boolean }> {
  const out: ArtifactEntry[] = [];
  let truncated = false;
  const add = async (runId: string, rel: string) => {
    const kind = classifyRunFile(rel);
    if (!kind) return;
    const st = await fs.lstat(path.join(runRoot(runId), ...rel.split("/"))).catch(() => null);
    if (!st || !st.isFile()) return; // symlinks and specials never listed
    if (out.length >= MAX_LISTED) { truncated = true; return; }
    out.push({ id: artifactIdFor(runId, rel), runId, kind, name: rel, sizeBytes: st.size, contentType: CONTENT_TYPES[path.extname(rel).toLowerCase()] ?? "application/octet-stream", downloadable: st.size <= ARTIFACT_LIMITS[kind] });
  };
  const walk = async (runId: string, relDir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || truncated) return;
    const entries = await fs.readdir(path.join(runRoot(runId), ...relDir.split("/")), { withFileTypes: true }).catch(() => []);
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      const rel = `${relDir}/${e.name}`;
      if (e.isDirectory()) await walk(runId, rel, depth + 1);
      else if (e.isFile()) await add(runId, rel);
    }
  };
  for (const runId of runIds) {
    if (!artifactIdSafe(runId)) continue;
    await add(runId, "stdout.txt");
    await add(runId, "stderr.txt");
    await walk(runId, "test-results", 1);
  }
  return { artifacts: out, truncated };
}

export class ArtifactTooLarge extends Error { constructor(readonly limit: number) { super(`Artifact exceeds the ${limit}-byte download limit`); } }

/**
 * Reads one artifact for download. Returns null when the id is not an allowlisted file of one of
 * `runIds` (callers answer 404). Security failures throw ArtifactSecurityError (never a raw fallback).
 */
export async function readRunArtifact(projectId: string, runIds: string[], artifactId: string) {
  if (!/^a_[A-Za-z0-9_-]{32}$/.test(artifactId)) return null;
  const entry = (await listRunArtifacts(runIds)).artifacts.find((a) => a.id === artifactId);
  if (!entry || !runIds.includes(entry.runId)) return null;
  const ref = { runId: entry.runId, rel: entry.name };
  const kind = classifyRunFile(ref.rel);
  if (!kind) return null;
  const root = runRoot(ref.runId);
  const candidate = path.join(root, ...ref.rel.split("/"));
  const st = await fs.lstat(candidate).catch(() => null);
  if (!st || !st.isFile()) return null;
  if (st.size > ARTIFACT_LIMITS[kind]) throw new ArtifactTooLarge(ARTIFACT_LIMITS[kind]);
  const a = await downloadableArtifact({ root, candidate, projectId, runId: ref.runId, trace: kind === "trace" });
  if (a.data.length > ARTIFACT_LIMITS[kind]) throw new ArtifactTooLarge(ARTIFACT_LIMITS[kind]);
  const base = path.basename(ref.rel).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "artifact";
  return { kind, data: a.data, contentType: kind === "log" ? "text/plain; charset=utf-8" : a.type, filename: kind === "trace" ? `sanitized-${base}` : base, sanitized: a.sanitized, redacted: kind === "log" };
}
