import { resolveBaseUrl } from "../lib/baseUrl.js";

export function resolveOperatorQaBaseUrl(sources: {
  environmentBaseUrl?: string | null;
  contextBaseUrl?: string | null;
  sharedStepsBaseUrl?: string | null;
  repoUrl?: string | null;
}): string | undefined {
  return resolveBaseUrl(
    {
      environmentBaseUrl: sources.environmentBaseUrl,
      override: sources.contextBaseUrl,
      sharedStepsBaseUrl: sources.sharedStepsBaseUrl,
      repoUrl: sources.repoUrl,
    },
    { order: ["environmentBaseUrl", "override", "sharedStepsBaseUrl", "repoUrl"] }
  ) ?? undefined;
}

export function isRunnerSetupFailure(message: string | null | undefined): boolean {
  return /(?:config\.webServer|webServer.*(?:start|failed)|\bvite:\s*not found|command not found|executable doesn't exist|no tests? found|no test files? found|browser.*(?:launch|closed|crash)|econnrefused|err_connection|net::)/i.test(
    message ?? ""
  );
}

