import assert from "node:assert/strict";
import test from "node:test";
import { playwrightFailureKind, runnerArtifactReferences } from "./run-reporting.js";

test("Playwright setup failures are reported as infrastructure, not assertions", () => {
  assert.equal(
    playwrightFailureKind(["Error: Process from config.webServer was not able to start. Exit code: 1"]),
    "infrastructure"
  );
  assert.equal(playwrightFailureKind(["expect(locator).toBeVisible() failed"]), "assertion");
});

test("runner evidence remains addressable even when setup fails before a report exists", () => {
  assert.deepEqual(runnerArtifactReferences("run-1", false), {
    stdoutLog: "runner-logs/run-1/stdout.txt",
    stderrLog: "runner-logs/run-1/stderr.txt",
  });
  assert.equal(runnerArtifactReferences("run-1", true).reportJson, "runner-logs/run-1/report.json");
});

