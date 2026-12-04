import assert from "node:assert/strict";
import test from "node:test";
import { isRunnerSetupFailure, resolveOperatorQaBaseUrl } from "./operator-qa-policy.js";

test("Operator QA preserves the authorized project application URL for a git-backed project", () => {
  assert.equal(
    resolveOperatorQaBaseUrl({
      sharedStepsBaseUrl: "https://app.example.test/",
      repoUrl: "https://github.com/example/app.git",
    }),
    "https://app.example.test"
  );
});

test("Operator QA keeps explicit environment and request URL precedence", () => {
  assert.equal(
    resolveOperatorQaBaseUrl({
      environmentBaseUrl: "https://environment.example.test",
      contextBaseUrl: "https://request.example.test",
      sharedStepsBaseUrl: "https://project.example.test",
    }),
    "https://environment.example.test"
  );
  assert.equal(
    resolveOperatorQaBaseUrl({
      contextBaseUrl: "https://request.example.test",
      sharedStepsBaseUrl: "https://project.example.test",
    }),
    "https://request.example.test"
  );
});

test("runner setup failures are distinct from assertion failures", () => {
  assert.equal(isRunnerSetupFailure("Error: Process from config.webServer was not able to start. Exit code: 1"), true);
  assert.equal(isRunnerSetupFailure("sh: 1: vite: not found"), true);
  assert.equal(isRunnerSetupFailure("expect(locator).toBeVisible() failed"), false);
});

