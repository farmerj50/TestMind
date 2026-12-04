# Test execution traceability

Status: evidence record, not a security control  
Reviewed: 2026-12-03 against the current uncommitted worktree  
Finding: F-01 remains **OPEN and unremediated**

This document traces the existing TestMind execution paths without changing them. It is based on source inspection and the previously recorded synthetic F-01 reproduction. No database contents, production settings, credentials, PII, queues, or production services were accessed. Documentation does not provide process isolation.

## 1. Human execution flow

| Stage | Current behavior | Durable or observable evidence |
|---|---|---|
| Authentication | Human API routes use Clerk `getAuth(req)` and reject a missing `userId`. | Clerk holds the authentication session externally. The inspected direct-run path does not persist a Clerk session ID or request ID with the run. |
| Project authorization | `POST /runner/run` loads the requested `Project` and requires `Project.ownerId === userId`. Project test-run creation and generated-test routes use equivalent owner predicates. | `Project.id`, `Project.ownerId`, and optional `Project.orgId`. |
| Requirements/planning/generation | TestMind generation routes require an owned project and write generated specs beneath an adapter/user/project-scoped directory. Autonomous QE creates a project-bound `OperatorJob`, then persists stage tasks, plans, and artifacts. | `Project.sharedSteps` and application knowledge; `OperatorJob`, `OperatorTask`, `OperatorArtifact`, `OperatorDecision`, and `OperatorApproval` for autonomous work. Simple generation also relies on generated files on disk. |
| User-authored suite content | An owner can create a `CuratedSuite` for their project with `POST /tm/suite/projects`. `PUT /tm/suite/spec-content` verifies that suite ownership, bounds the path to the suite root, and writes the supplied string. It does not constrain the JavaScript/TypeScript semantics of that string. | `CuratedSuite` identifies the logical project and filesystem root. The source bytes live on disk; the write does not create a source revision or general audit event. |
| Run admission | `POST /runner/run` validates the body, verifies project ownership, rate-limits per user, prevents a second active run for the project, creates a `TestRun`, and invokes the licensing admission path. | `TestRun` and, for organization-owned admitted roots, `UsageReservation`. The direct human `TestRun` records `trigger: user` but does not populate its available `actorType`/`actorId` fields. |
| Selection | The direct route accepts `suiteId`, `file`, `specPath`, and `files`. It resolves curated/generated paths and passes selected files to the runner. | Selection parameters are partly represented by `TestRun.paramsJson`; it does not contain a digest of the executed source/configuration/dependency closure. |
| Execution | The direct route invokes `runTests` in the API process's execution context. Queued runs use BullMQ and `runner/worker.ts`, which also invokes the same host runner. Playwright configuration, hooks, specs, dependencies, Node subprocesses, and browser processes run with host-process permissions. | Transient BullMQ job data, application logs, and runner stdout/stderr. Non-workflow successful BullMQ jobs use `removeOnComplete: true`, so the queue is not a durable audit ledger. |
| Result parsing and persistence | Playwright/Vitest/Jest output is converted to parsed cases. `persistParsedRunResults` creates or updates project-keyed `TestCase` rows and creates `TestResult` rows linked to the `TestRun`. The run is finalized with status, summary, timestamps, errors, report path, and artifact references. | `TestRun`, `TestCase`, `TestResult`, optional `TestHealingAttempt`, report files, traces, screenshots, and Allure artifacts. |
| Result access | `requireRunOwner` loads the run and its project and returns 404 unless the current Clerk user owns that project. Runner log, artifact, result, cancel, and rerun routes reuse this check. | The run-to-project relation is the primary human access-control anchor. |

Primary code: [`routes/run.ts`](../../apps/api/src/routes/run.ts), [`testmind/routes.ts`](../../apps/api/src/testmind/routes.ts), [`runner/node-test-exec.ts`](../../apps/api/src/runner/node-test-exec.ts), [`runner/persist-run-results.ts`](../../apps/api/src/runner/persist-run-results.ts), and [`lib/run-access.ts`](../../apps/api/src/lib/run-access.ts).

## 2. Autonomous and queued execution

Autonomous QE accepts bounded input kinds and an authorized project/target, resolves environment and credential references within that project, and creates an `OperatorJob`. Its workflow persists stage checkpoints and evidence, generates project-bound artifacts, and eventually creates/links test runs. `requestedBy` identifies a human requester; service-started jobs instead use `actorType: service`, `actorId`, and a null human requester.

`enqueueRun` publishes `{ runId, payload }` to the `test-runs` BullMQ queue through licensing admission. The worker reloads the `TestRun` and associated `Project` from PostgreSQL before execution and persists outcomes back to those records. Staged repair has additional binding and approval checks. The general queued-run path still trusts queue construction to keep `payload.projectId` consistent with the database-owned run; the inspected worker does not provide a universal assertion of that equality before all payload uses.

Primary code: [`routes/operatorQe.ts`](../../apps/api/src/routes/operatorQe.ts), [`runner/queue.ts`](../../apps/api/src/runner/queue.ts), [`runner/worker.ts`](../../apps/api/src/runner/worker.ts), and [`lib/licensing/admission.ts`](../../apps/api/src/lib/licensing/admission.ts).

## 3. Machine-principal path

The `/v1` machine API is registered only when the public-API feature flag is explicitly enabled and an API-key pepper is configured. A request then passes these controls:

1. A bearer key is parsed, hashed, compared in constant time, and checked for expiry, revocation, and disabled principal state.
2. The service principal must have the route scope.
3. The organization must have the licensed API feature.
4. Project resolution rechecks the principal's organization, the project's organization, and an explicit `ServicePrincipalProject` permission. Unauthorized resources are concealed as not found.
5. Mutations use idempotency/admission controls and create an organization audit event.

The inspected machine routes accept structured requirements, QE inputs, or references to already-existing project suites. `createExecution` verifies that the selected suite belongs to the authorized project. No `/v1` arbitrary spec-content upload route was found. These controls reduce machine-API exposure but do not isolate any Node code that ultimately reaches the existing runner.

Primary code: [`index.ts`](../../apps/api/src/index.ts), [`public-api/v1/plugin.ts`](../../apps/api/src/public-api/v1/plugin.ts), [`lib/authz/api-keys.ts`](../../apps/api/src/lib/authz/api-keys.ts), and [`lib/authz/scoped-resources.ts`](../../apps/api/src/lib/authz/scoped-resources.ts).

## 4. Records that establish provenance and outcome

| Question | Existing evidence | Qualification |
|---|---|---|
| Which human owns the project? | `Project.ownerId` | Current ownership is clear; it is not a historical execution actor record. |
| Which service was admitted? | `ServicePrincipal`, `ApiKey`, `ServicePrincipalProject`, plus job/run actor fields | API keys store a hash and identifier, not the bearer secret. |
| Who requested autonomous work? | `OperatorJob.requestedBy` or `actorType`/`actorId` | Stronger than the direct human-run path. |
| Which project and run executed? | `TestRun.projectId`, `OperatorTask.testRunId`, job/task/artifact links | Relational evidence is durable in PostgreSQL. |
| What was requested? | `TestRun.paramsJson`, `OperatorJob.contextJson`, stage inputs/checkpoints, generation artifacts | No universal immutable digest of every executed file, imported config, hook, dependency, or environment. |
| Was it licensed/admitted? | `UsageReservation` for organization-owned admitted roots; decision and actor fields | User-owned projects may be `not_applicable`. Not every allowed human action creates a general audit event. |
| What ran in the queue? | BullMQ job ID and payload | Successful non-workflow jobs may be removed; use PostgreSQL records as the durable source. |
| What happened? | `TestRun` status/timestamps/summary/error, `TestResult`, `TestCase`, reports and artifacts | Good outcome evidence, but artifact/source retention and database backup consistency were not verified here. |
| Who approved repair/action work? | `OperatorApproval.requestedBy`/`resolvedBy`, decisions, tasks, and repair records | Applies to those workflows, not ordinary direct spec execution. |
| Is there a general audit trail? | `OrgAuditEvent` covers selected organization/machine events. `AuditLog` is explicitly evaluation-scoped. | There is no inspected, universal execution audit stream for every human request and filesystem source edit. |

## 5. Cross-project controls

Existing controls include:

- Clerk authentication plus `Project.ownerId` checks on human project, generation, suite, secret, and run routes.
- Run/result/artifact access resolved through `TestRun -> Project -> ownerId`.
- Project-keyed uniqueness for test cases and project predicates in normal reads/writes.
- Project-scoped generated and curated roots, with `ensureWithin` traversal checks on suite-content writes.
- Service-principal organization checks, explicit project grants, route scopes, key revocation/expiry/disable checks, and not-found concealment.
- Project-bound lookup of environments and saved credential references in the autonomous QE path.

The following gaps prevent a blanket claim of complete project isolation:

- **Direct-run suite binding:** `POST /runner/run` authorizes `projectId`, but its `CuratedSuite` lookup by `suiteId` is not constrained to that project and is not followed by an equality check. An authenticated owner who knows another suite ID may be able to select that suite while charging the run to their own project. This is a confirmed code-level authorization defect; no cross-account runtime exploit or data disclosure was attempted in this documentation task.
- **Absolute selected paths:** `resolveSelectedPath` gives an existing absolute `file` value priority. This can cross the intended project filesystem boundary when a caller knows a host path. Runtime reach and disclosure were not exercised.
- **Global curated fallback:** when a selected file is missing, the direct route can search all curated suite directories by relative path and then by basename. That search is not project-scoped.
- **Queue payload trust:** the normal worker relies on trusted queue writers for consistency between the payload project and the database-owned run. Redis is not a customer entry point in the inspected design, but corruption or a privileged queue publisher could violate the assumption.
- **Persistence trust:** `persistParsedRunResults` accepts both `runId` and `projectId` and does not itself assert that the run belongs to that project. Current callers are expected to provide the matching pair.

Opaque CUIDs, owner-scoped suite listing, and an unexposed Redis service reduce opportunistic exploitation. They are mitigations, not authorization boundaries that close the identified binding defects.

## 6. Can an authenticated user submit arbitrary Node.js code?

**Yes, through the current human curated-suite workflow.** This is not limited to AI-generated tests:

1. An authenticated project owner creates a `CuratedSuite` for an owned project.
2. The owner writes an arbitrary content string to a bounded path in that suite.
3. The owner requests `/runner/run` with the project, suite, and file selection.
4. The selected Playwright/Node source is executed by the existing host runner.

Path containment prevents writing outside the suite root at step 2, but it does not constrain what the source does when Node executes it. Generation and autonomous QE routes are more structured, but the curated editor makes arbitrary authenticated source submission reachable independently of model generation.

This conclusion does **not** establish unauthenticated remote code execution, a Clerk bypass, a production compromise, or a cross-tenant data breach. It establishes a customer-reachable, authenticated execution path for a project owner or a party controlling that owner's session.

## 7. Credential exposure trace (categories only)

No secret values were inspected.

| Category | Storage/use | Exposure at the current runner boundary |
|---|---|---|
| Platform service credentials | API/worker environment: database and queue connections, identity-provider server credentials, encryption material, model/provider credentials, integration/webhook/billing/licensing material, signing/pepper values, deployment metadata and internal service locations | `runTests` constructs child environments from `...process.env`; test/config/hook/dependency/subprocess code can read inherited entries. |
| Saved project execution credentials | `ProjectSecret`, encrypted at rest by application code and listed to clients without values | Direct `/runner/run` decrypts **all** secrets for that project and adds them to the test process environment. Autonomous QE resolves selected references, which is narrower. Once injected, hostile test code can read them. |
| Environment/session material | Project `Environment` variables, including selected session state/cookie material | May be transformed into browser state or environment input. It is within the same unisolated process boundary. |
| Repository credentials | Connected account/integration token, decrypted for repository access; a legacy plaintext fallback remains in worker code | Used by checkout logic. Whether a particular token reaches a given test child depends on the path, but host filesystem/process/network permissions remain shared. |
| One-run QE credentials | Stored under generated project-secret keys, referenced by a job, and removed on completion/cancel on a best-effort basis | Intended to be scoped to one run, but isolation is still absent during that run. |
| Generation-form credentials | Generation endpoints accept test-user credentials and assign them to API-process environment entries before completing authentication/ownership checks | This creates process-global lifetime/concurrency ambiguity and can make the values inheritable by later child execution. No value was inspected and no race was reproduced. |

Output redaction and the fact that spawn logging omits the environment help prevent accidental evidence disclosure. They cannot stop executing code from reading a secret and sending it through an allowed or otherwise reachable process-level connection.

## 8. Traceability gaps

| ID | Gap | Consequence |
|---|---|---|
| T-01 | Direct human `TestRun` rows do not populate `actorType`/`actorId`; no Clerk session/request correlation was found. | The requester is inferred from current project ownership rather than durably attributed. |
| T-02 | Curated source writes are not versioned or generally audited. | The exact author/time/content that produced a run cannot always be reconstructed. |
| T-03 | No immutable execution manifest hashes all source, config, hooks, dependencies, environment-name allowlist, target authorization, and runner build. | Stored outcomes cannot prove exactly which executable closure ran. |
| T-04 | Allowed human admissions are not represented by a universal `OrgAuditEvent`; `AuditLog` is evaluation-specific. | Security investigation requires joining partial records and logs. |
| T-05 | BullMQ successful-job retention is intentionally short for common paths. | Queue payload history is not durable provenance. |
| T-06 | Direct runs inject every project secret but do not persist a safe list of credential references/categories exposed to that run. | Post-incident exposure scope is hard to determine without revealing values. |
| T-07 | Filesystem artifacts and database metadata have separate retention/backup concerns. | A database row may outlive source/evidence or vice versa. |
| T-08 | Suite/project, selected-path, global-fallback, worker-payload, and persistence pairings rely on incomplete or caller-level binding. | Cross-project invariants are not uniformly enforced at every boundary. |
| T-09 | Deployed flags, public route registration, worker topology, environment contents, and log aggregation were not inspected in production. | Source-level controls cannot establish the actual production exposure. |

## 9. Trace conclusion

The original synthetic F-01 reproduction demonstrated a real subprocess-permission weakness using the actual runner, a synthetic environment canary, and a loopback sink. Source tracing now shows that the same runner is reachable from an authenticated project-owner path that accepts arbitrary curated suite source. The reproduction did not prove the full route end to end, and it did not demonstrate a breach, but F-01 is not merely a theoretical subprocess property.

F-01 remains **OPEN**. Nothing in this document filters the environment, confines files, restricts process-level egress, or isolates Node/browser/subprocess execution.

