# @testmind/sdk

TypeScript/JavaScript client for the TestMind integration API (`/v1`, API version `2026-12-01`), plus the `testmind` CLI for CI/CD. Node 20.3+, no runtime dependencies. **Not published**: build with `pnpm --filter @testmind/sdk build` and install the tarball from `npm pack`.

## Authentication

Create a service principal in your organization (`/orgs/:slug/service-principals`), grant it the project permissions it needs, and issue a key. Provide the key as `TESTMIND_API_KEY`; never hard-code it.

- `execute` implies `read`; `repair` implies `read`; `manage` implies all.
- The key is shown once.

## Example: run a suite and gate on the results

```ts
import { TestMindClient, evaluateGates, parseGates } from "@testmind/sdk";

const client = new TestMindClient({ apiKey: process.env.TESTMIND_API_KEY, baseUrl: "https://testmind.example.com/v1" });

const run = await client.tests.execute({ projectId: "project-id", suiteId: "suite-id" });
const results = await client.tests.waitForResults(run.id, { timeoutMs: 30 * 60_000 });

const gate = evaluateGates(results, parseGates("passRate>=95,failed<=0"));
if (!gate.passed) process.exit(1);
```

Autonomous QE instead of a fixed suite:

```ts
const qe = await client.qeRuns.start("project-id", { inputKind: "app_url", input: "https://app.example.com" });
await client.executions.waitForCompletion(qe.id, { onEvent: (e) => console.log(e.type) });
const junitXml = await client.executions.junit(qe.id);
```

## Lifecycle vs test outcome

`status` is the raw job state. Use `lifecycle` to see whether the execution finished, and `outcome` to see what the tests did:

- `lifecycle`: `queued | running | waiting | paused | completed | failed | canceled`.
- `outcome.result`: `pending | passed | failed | no_tests | not_run | error`, with real `total/passed/failed/skipped/errors` counts.
- A completed execution with failing tests reports `lifecycle: "completed"` and `outcome.result: "failed"`.
- `error` means no results were produced because something other than a test failed (see `outcome.infrastructureError`). The CLI exits 6 for it, never 1.

## Run evidence (screenshots, traces, logs)

Requires the `artifacts:read` scope plus project `read`.

```ts
const { artifacts, limits } = await client.executions.artifacts(executionId);
const shot = artifacts.find((a) => a.kind === "screenshot");
const file = await client.executions.downloadArtifact(executionId, shot!.id, { maxBytes: limits.screenshot });
```

- Only Playwright screenshots, traces, videos and `stdout`/`stderr` logs are exposed.
- Logs are redacted. Traces are served only as the sanitized copy; one that cannot be sanitized gets 422.
- Each kind has a byte limit (413 over it). The SDK also enforces `maxBytes` while streaming.
- `testmind run --artifacts-dir dir` downloads them into `dir/artifacts/` and writes `dir/artifacts.json`. A missing scope only skips this; the build doesn't fail.

## Errors

Every API failure throws a subclass of `TestMindError` carrying `status`, `code` and `requestId`:

| Error class | When |
|---|---|
| `AuthenticationError` | 401 |
| `PermissionError` | 403, missing scope |
| `EntitlementError` | 403, license, quota or feature |
| `NotFoundError` | 404: missing **or not visible to you** |
| `ValidationError` | 400 / 422 |
| `ConflictError` | 409 |
| `RateLimitError` | 429, with `retryAfterSeconds` |
| `ServerError` | 5xx |
| `NetworkError` | transport failure |
| `TimeoutError` | client-side wait exceeded |

## Retries and idempotency

- GETs retry network errors, 429 (honouring `Retry-After`) and 5xx with bounded backoff.
- Calls that create work (`executions.start`, `qeRuns.start`, `analyses.start`, `executions.retry`, `executions.requestRepair`) always send an `Idempotency-Key`, reused across retries, so a retry can never start duplicate work. Pass your own `{ idempotencyKey }` to make retries across process restarts safe too.
- Other POSTs (e.g. `cancel`) are not retried automatically.

## Webhooks

```ts
const { webhook, secret } = await client.webhooks.create("https://hooks.example.com/testmind", ["execution.succeeded", "execution.failed"]);
// store `secret` in your secret manager - it is shown once

import { verifyWebhook, InMemoryDedupe } from "@testmind/sdk";
const dedupe = new InMemoryDedupe(); // use a shared store with several receiver instances
const r = verifyWebhook({ secret, headers: req.headers, body: rawBody, dedupe });
if (!r.ok) return res.status(400).end(); // bad_signature | stale_timestamp | replayed | ...
```

Deliveries are signed with HMAC-SHA256 over `${id}.${timestamp}.${rawBody}` and delivered at least once: always dedupe by id.

## CLI

```
testmind run --project <id> [--suite <id> | --qe <app-url>] [--gate "passRate>=95,failed<=0"] \
             [--timeout 30m] [--junit out.xml] [--json out.json] [--artifacts-dir dir]
testmind results <executionId> [--gate ...]
testmind cancel <executionId>
```

| Exit code | Meaning |
|---|---|
| 0 | Gate passed |
| 1 | Gate failed |
| 2 | Usage error |
| 3 | Authentication, permission, entitlement, or not visible |
| 4 | Timeout (the execution is canceled) |
| 5 | Canceled |
| 6 | Infrastructure error |

The CLI reads the key only from the environment and refuses `--api-key`. Pipeline templates are in `integrations/ci/`.
