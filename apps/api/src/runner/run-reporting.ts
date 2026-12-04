import path from "node:path";
import { isRunnerSetupFailure } from "./operator-qa-policy.js";

export type PlaywrightFailureKind = "infrastructure" | "assertion";

export function playwrightFailureKind(messages: Array<string | null | undefined>): PlaywrightFailureKind {
  return messages.some((message) => isRunnerSetupFailure(message)) ? "infrastructure" : "assertion";
}

export function runnerArtifactReferences(runId: string, hasReport: boolean): Record<string, string> {
  const root = path.posix.join("runner-logs", runId);
  return {
    ...(hasReport ? { reportJson: path.posix.join(root, "report.json") } : {}),
    stdoutLog: path.posix.join(root, "stdout.txt"),
    stderrLog: path.posix.join(root, "stderr.txt"),
  };
}

