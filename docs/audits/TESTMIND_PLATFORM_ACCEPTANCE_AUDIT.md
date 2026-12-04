# TestMind platform acceptance audit

Audit date: 2026-12-02. Scope: the current local repository and existing development stack. This is an independent inspection and focused verification report, **not approval to deploy or implement remediation**.

## A. Executive summary

**Recommendation: do not approve this tree for general, multi-tenant production execution of untrusted/generated code.** Continue controlled development acceptance with trusted fixtures. The browser egress proxy is useful but is not a security boundary around the Node process executing specifications. A real local runner invocation demonstrated secret inheritance and a network connection outside that proxy. Separate defects affect standalone API execution and external quality-gate accuracy.

Confirmed working capabilities include project/run-scoped generated-suite persistence, preservation of support modules, explicit execution links, persisted QE stages and repair revisions, bounded workflow control and checkpoint logic, browser-proxy filtering, and SDK/webhook contract behavior. **135 focused existing tests passed**, supplemented by a bounded real Playwright subprocess and synthetic defect probes. Passing tests do not negate the defects exposed by the additional probes.

Six confirmed defects are recorded below: one Critical and five Major. Release blockers are Node isolation, standalone API outbound-policy bypass and credential persistence, silently omitted API session authentication, and incomplete result aggregation presented as a complete passing quality gate. Machine admission also violates its always-enforced contract when licensing mode is `off`; that combination was tested in memory, not enabled on the live stack.

### Baseline and evidence boundaries

- Branch: `fix/autonomous-qe-run-linkage`.
- HEAD: `96bdfa9563e8876a76a891730945facd65a851ea`.
- The working tree was already dirty: 109 short-status entries, including substantial licensing, public API, workflow, autonomous QE, Copilot, schema/migration, generated/curated-data and evaluation work. HEAD alone does not identify the audited tree. Initial fingerprint output was partially truncated; it yielded 716 usable SHA-256 baseline hashes, not a complete repository snapshot. All 716 matched at the end. The incomplete hash entry was excluded, not reported as a file change.
- Existing listeners: web `5174`, API `8787`, PostgreSQL `5432`, Redis `6379`. Web root returned HTTP 200; API `/health` returned `{"ok":true}`; `/v1/projects` returned 404.
- Local configuration parsing confirmed database host `127.0.0.1`, database `testmind`, `NODE_ENV=development`, `START_WORKERS=1`. Public API flag, licensing mode, usage-reconciliation interval and webhook-dispatch interval were unset in `apps/api/.env`; defaults are disabled public API, `observe` licensing and disabled periodic usage/webhook dispatch. File configuration is not proof that a process has no inherited environment overrides. The live `/v1` 404 independently confirms that surface was unavailable.
- Database inspection used a direct local Prisma client with a localhost guard and `SET TRANSACTION READ ONLY`. Redis commands were read-only. No application write endpoints, production systems, real API credentials, AI calls, jobs or contaminated historical executions were invoked.
- **Evidence labels:** Executed = newly run here; Stored = read-only existing DB/files; Inspected = source examination; Reused = assertions in the prior RC report, not rerun or independently certified; Unverified = not demonstrated.
- The new request supersedes the earlier deployment request. No commit, push, merge, tag, deployment, schema/configuration change, remediation or historical-record rewrite was performed.

## B. Component assessment

| Component | Implementation / local operation | Verification and limitations |
|---|---|---|
| Dashboard/navigation | Implemented; web serves pages | Executed clean-browser visits to `/`, `/operator`, `/api-testing`, `/workflows`, no page errors. All 23 sidebar destinations have route declarations. Only landing content and authenticated-page shells were observed; not signed-in business workflows. |
| Projects, organizations, environments | Implemented routes, ownership checks and UI | Inspected; create/edit/delete, invites and billing actions were not executed because writes were prohibited. No claim that every control works. |
| Discovery/application knowledge | Implemented project-scoped knowledge, route evidence and planner | Focused planner/route-evidence tests passed. Existing run retains discovery/plan artifacts. No new crawl or model operation. Historical rejected TestMind-like routes in a Bes plan are not evidence of current successful coverage. |
| Suites/test cases/test data | Implemented generated and curated storage; locally present | Stored representative manifest resolves all 20 specs and 18 dependencies. Dependency synchronization and path-scope tests passed. Authenticated Suites interaction and all data-editing controls remain unverified. |
| Autonomous QE | Implemented end-to-end stages on OperatorJob/tasks; existing runs persisted | Stored lifecycle traced below; focused in-memory orchestration and generation-policy tests passed. Prior RC real-worker E2E reused. No new autonomous job, credentials or AI spending. Security boundary broken by F-01. |
| Generation/assertions | Implemented deterministic and AI paths | Missing actions fail visibly; assertion-intent guards and weak-assurance planning tested. This is not a proof that every model-generated assertion is meaningful. Old frozen plans lack newer assurance labels. |
| Diagnosis/repair | Implemented validation, bounded proposal retries, approval and verification/rollback records | Policy tests passed; representative failed repair preserves original/repaired source, diff and recorded rollback. Actual new model repairs not executed. |
| Workflow editor and engine | Implemented graph contracts, typed ports, variables, branches, checkpoints, adapters and inspector | 21 engine tests plus selected adapter/autonomous tests passed with in-memory persistence. Real editor save/run and live crash/restart not newly tested. |
| Playwright worker | Operational queue consumer and prior stored executions | One actual local `runTests` invocation verified the F-01 boundary failure. Browser-proxy fixtures passed. External-URL server-skip/base-URL/setup-classification policies passed. Full queue integration reused, not rerun. |
| API testing | Implemented CRUD, HTTP methods, substitution, query/body, status/JSON/schema assertions | **Partly broken:** F-02/F-03/F-04 in standalone execution. Workflow API path has additional policy/redaction and rejects unsupported session injection. No standalone extraction/chained-response contract or retry loop found in `runApiTests`. |
| pytest/Python Script | Implemented opt-in sandbox path | Source checks image digest, container settings, no network, nonroot user, read-only root, resource limits and approval. Runtime Docker isolation was not newly exercised; do not infer it protects Node tests. |
| Research/dev/security/specialized agents | Routes and existing worker integrations present | Inspected at entry-point/integration level; individual model behavior, external scanners, GitHub writeback and interactive sessions not accepted by this audit. |
| Reports/analytics/history | Implemented task/run/result/artifact links | Representative data reconciled. Public quality-gate aggregation **broken at scale** (F-05). Historical scenario totals are not unique executed-test totals. All dashboard calculations not independently exercised. |
| Authentication/authorization | Clerk UI/API and machine-principal scopes/grants implemented | Ownership and machine resource resolution inspected; project refusal/path tests executed in isolation. No authenticated multi-user live session. No blanket assertion that cross-tenant bypass is impossible. |
| Licensing/metering/outbox | Implemented transactional ledger and recovery; local ledger empty at observation | Source and prior RC evidence only for DB concurrency/recovery. F-06 reproduced with in-memory adapters. Periodic reconciliation not configured in local env. |
| Public `/v1`, OpenAPI, evidence | Implemented; live local API disabled | Scopes, grants, revocation and evidence contracts inspected; prior RC authenticated E2E reused. Not enabled for this audit. F-05 blocks reliable unrestricted quality gates. |
| TypeScript/Python SDK, CLI, CI | Implemented, unpublished local packages/templates | 11 TypeScript client/webhook tests passed. Python/CLI/CI execution evidence reused from RC; not a new live authenticated client submission. |
| Webhooks | Implemented signing, replay defense and dispatch | Focused verification/replay tests passed. Delivery scheduler off by default and not configured in local env; external delivery/retries not exercised. |
| Observability/recovery | HTTP logs, task stages, artifacts, queue consumers and recovery modules implemented | Read-only health/queue checks succeeded; stale DB status and readiness/alerting limitations remain (section F). |

Primary inspected contracts: `apps/web/src/routes/AppRoutes.tsx`, `components/layout/SideNav.tsx`, `components/ProtectedRoute.tsx`; `apps/api/src/routes/{operatorQe,apiTesting,workflows,workflowGraphs}.ts`; `testmind/{routes,suite-sync,generated-suite-access}.ts`; `runner/{operator-worker,qe-orchestrator,workflow-engine,workflow-handlers,workflow-recovery,python-node,pytest-sandbox}.ts`; `lib/{qe-plan,qe-coverage,route-evidence,repair-verification,repair-rollback}.ts`; `lib/authz/{api-keys,principal,scoped-resources}.ts`; `lib/licensing/{admission,reconcile}.ts`; `public-api/v1/{plugin,services,artifacts}.ts`.

### Architecture and autonomous lifecycle

The React UI calls Fastify routes; Prisma persists PostgreSQL state; BullMQ/Redis dispatch existing workers. QE reuses OperatorJob (`type=qa`, autonomous/QE context), ordered stage OperatorTasks, execution tasks, TestRuns, TestResults and OperatorArtifacts. Generated files reside under adapter/user storage, logical project, then `qe-runs/<jobId>`. Curated storage is separate. Repair attempts reference the original run/result/case and preserve revision fields. Graph workflows freeze versions, persist task state/checkpoints, and delegate UI/API/autonomous work through existing executors.

`workflow-engine.ts:34` (`advanceWorkflow`) checks authorization, duration/execution limits, branches, typed outputs and cancellation. It refuses ambiguous replay of interrupted side-effecting inline work without a checkpoint. `workflow-handlers.ts:85` scopes API collections to the project; UI children retain deterministic/checkpointed IDs. Workflow completion is based on normalized evidence rather than a child job's merely completed status. Selected execution tests confirm these contracts, not every possible graph.

`repair-executor.ts:718` bounds proposal attempts to two and validates structured operations before applying them. Configured full-rewrite fallback still passes patched-spec validation. `repair-policy.ts:526` rejects empty, oversized, malformed and unsupported operations; `validateAssertionIntent` at line 353 rejects weakening patterns. Invalid JSON is a proposal-generation failure, not an application assertion failure. No new invalid-model-response investigation against an external provider was authorized. Pattern-based intent validation is not a formal semantic proof.

## C. Confirmed defect register

### F-01 — Critical — Node specifications escape browser egress and inherit worker environment

- **Location:** `apps/api/src/runner/node-test-exec.ts`, `runTests`, lines 355–369 (environment), 475 (proxy wrapper), 527–540 (subprocess); `apps/api/src/lib/trace-capture.ts`, `createRestrictedTraceConfig`, lines 36–60.
- **Expected:** untrusted/generated test code cannot read service credentials or connect to unauthorized internal/external destinations. The execution boundary must include configuration loading, hooks, dependencies and Node code, not only browser traffic.
- **Actual:** the child receives `...process.env` and runs as a normal process. The wrapper configures Playwright `use.proxy`; `node:http` does not use it. Importing the original config also executes code outside a browser boundary.
- **Executed reproduction:** `.tmp/acceptance-audit-2026-12-02/verify.mjs` invokes the actual `runTests` with a real egress proxy and a single local spec. Only a synthetic sentinel is provided. The spec reads that inherited value and sends it to a loopback-only HTTP sink. Runner exit 0; sink received the sentinel; proxy statistics `allowed:0, denied:[]`. The actual application `.env` was not loaded into this subprocess and no real secrets were used.
- **Impact:** a user-controlled, compromised or prompt-injected spec can reach worker-accessible services and potentially disclose inherited service secrets. The demonstrated vulnerability is local; no production exploitation is claimed. Browser-proxy success tests do not mitigate this bypass.
- **Recommended correction:** retain existing orchestration but execute Node workloads in an isolated per-run environment with an allowlisted environment, confined filesystem and enforced network boundary covering every process. Do not treat source scanning or a browser proxy as sufficient. Until that exists, restrict execution to trusted code/operators with an explicit threat-model limitation.
- **Targeted regressions:** original-config and spec-level `http`, `https`, `fetch`, sockets and subprocess attempts; synthetic environment/file canaries; browser/APIRequestContext alternative creation; ensure denied destinations receive zero connections while the authorized fixture still works.

### F-02 — Major — Standalone API execution bypasses outbound target policy

- **Location:** `apps/api/src/runner/api-test-service.ts`, `runApiTests`, lines 184–190 and 240–251; `apps/api/src/routes/apiTesting.ts`, collection POST, lines 141–158.
- **Expected:** authorized project access is necessary but not sufficient to permit arbitrary connections from the server. Every API execution path enforces the same destination policy at connection time.
- **Actual:** workflow execution uses `workflowHttpRequest`; standalone execution calls `undici.request(finalUrl)` directly. Collection creation validates only a nonempty base URL. The standalone worker performs project matching but no outbound-policy check.
- **Executed reproduction:** real HTTP requests from the actual service function (in-memory DB adapters) reached an unapproved `127.0.0.1` sink and returned passing results. No network-policy approval/fixture override was supplied to that API service. No internal service other than the synthetic sink was contacted.
- **Impact:** authenticated collection authors can cause server-side requests to worker-reachable private services; potential SSRF. This is distinct from F-01 and does not require executable test code.
- **Recommended correction:** reuse the existing checked HTTP transport for standalone API tests, with explicit authorized environment/target context and connection-time destination checks.
- **Targeted regressions:** standalone GET/POST/PUT/PATCH/DELETE to approved fixtures; deny loopback/private/metadata addresses and DNS rebinding; verify response bodies, redirect handling and cancellation stay bounded.

### F-03 — Major — Configured API authentication session is silently omitted

- **Location:** `apps/api/src/runner/api-test-service.ts`, `runApiTests`, lines 197–222.
- **Expected:** inject the supported, correctly scoped authentication material or fail explicitly before the request. A passing authenticated test must have actually used its configured authentication.
- **Actual:** an `authenticated` SecurityAuthSession passes the check, but no token/cookie is loaded or injected. The request proceeds normally. The workflow path correctly refuses this unsupported operation instead.
- **Executed reproduction:** an in-memory authenticated session with a synthetic storage path and an HTTP-200 fixture produced `status:passed`; the sink observed no Authorization header. The code also performs no cookie injection.
- **Impact:** false confidence in authenticated API coverage and misleading authorization-negative tests.
- **Recommended correction:** smallest safe change is to fail closed consistently, naming unsupported authentication, until a supported project-scoped injection contract exists.
- **Targeted regressions:** authenticated, expired, unavailable and cross-project session cases; verify unsupported sessions cause no request; supported sessions must assert the actual received credential, not only response status.

### F-04 — Major — Standalone API result persistence leaks reflected credentials

- **Location:** `apps/api/src/runner/api-test-service.ts`, `runApiTests`, lines 257–258 and 298–306.
- **Expected:** secret values are redacted consistently from persisted body previews, assertion details and errors on every execution entry point.
- **Actual:** response headers are redacted, but body/assertion/error value sanitization is conditional on `workflowRunId`. Standalone responses are stored raw.
- **Executed reproduction:** a local fixture echoed a synthetic Authorization bearer string. Both persisted `bodyPreview` and `assertionResults` contained that string; result status was passed. Persistence was an in-memory capture, not the real database.
- **Impact:** credentials reflected by an endpoint can enter reports and historical evidence accessible beyond the intended secret boundary.
- **Recommended correction:** reuse workflow secret-value redaction for standalone runs before every persistence field, including errors. Keep assertions evaluated against actual values, and persist sanitized evidence.
- **Targeted regressions:** reflected authorization/cookies/environment secrets in JSON, text, assertion expected/actual values and request errors; verify reports contain no synthetic canary.

### F-05 — Major — Result cap can turn a failing execution into a complete passing gate

- **Location:** `apps/api/src/public-api/v1/services.ts`, `latestResults`, lines 177–195, especially `take:5000` at line 181; `executionOutcome`, lines 164–170; `deriveOutcome`, line 145.
- **Expected:** final quality gates account for every required case and its final attempt, or clearly fail/invalidate an incomplete aggregate.
- **Actual:** the earliest 5,000 result rows are retrieved before final-attempt deduplication. Later failures and repair results disappear. No truncation indicator reaches `executionOutcome`; a failed TestRun with some rows is not treated as a setup failure.
- **Executed reproduction:** production service functions with an in-memory Prisma adapter obeying `take`, 5,001 unique persisted-result fixtures (first 5,000 pass, last fails), terminal partial job and failed run: returned 5,000 results; outcome `passed`, total 5,000, failed 0, `complete:true`, no infrastructure error.
- **Impact:** external clients/CI gates can approve an execution containing a real failing case. Reruns also consume the cap and can leave stale final outcomes.
- **Recommended correction:** compute complete final-per-case results in the database or page deterministically through all attempts; paginate presentation separately from authoritative aggregates. Fail closed if completeness cannot be established.
- **Targeted regressions:** 5,001+ cases, final failure beyond cap, final pass/failure after many repair attempts, stable ordering with equal timestamps, consistent JSON/JUnit/gate totals. Also review QE detail's separate `take:2000` at `routes/operatorQe.ts:107` for explicit UI truncation; this audit did not reproduce a second gate failure there.

### F-06 — Major — Licensing `off` skips mandatory machine admission

- **Location:** `apps/api/src/lib/licensing/admission.ts`, `admitInTx`, lines 148–177, especially early return at line 156 and service override at line 177.
- **Expected:** machine-originated root work is enforced regardless of the human licensing rollout mode, as documented by the public API service contract.
- **Actual:** `baseMode === 'off'` returns before identifying the service actor and changing its effective mode to `enforce`. Entitlements/quotas are not resolved and no metering reservation is created by that admission call.
- **Executed reproduction:** actual module loaded through the existing VM harness, organization-owned queued operator job, service actor, `modeOverride:'off'`: `metered:false`, `blocked:null`, `mode:'off'`, entitlement resolver never invoked. No real DB or setting changed.
- **Impact:** if an operator enables machine API access while human licensing mode is off, work admission bypasses its quota contract. Public API feature/key checks still exist; this is not an authentication bypass. Current local public API was disabled and licensing defaulted to observe, so activation of the vulnerable combination was not observed.
- **Recommended correction:** determine effective actor-specific mode before the early return, preserving explicit behavior for unmetered legacy/user projects and child/resume accounting.
- **Targeted regressions:** service/user/system actor × off/observe/enforce × org/user project; blocked quotas, child/resume dedupe and transactional rollback.

## D. Architecture and security risks

### Confirmed vulnerabilities and correctness failures

F-01 is a runtime isolation vulnerability; F-02 is a standalone server-side network-policy bypass; F-04 is a secret-persistence vulnerability. F-03 and F-05 are test-evidence correctness failures. F-06 is a configuration-dependent admission/accounting defect. The probes used local sinks and synthetic data only; they do not establish a breach.

Positive controls inspected: machine API keys use a peppered hash, constant-time comparison, expiry/revocation/disabled-principal checks (`lib/authz/api-keys.ts:15,28`); resource resolvers recheck organization and project grants (`scoped-resources.ts:11,44`); user-owned projects are not machine reachable; the production plugin is wired to a Redis rate limiter. Generated-path normalization rejects traversal. Browser proxy tests verify disallowed subresources, fetch, WebSockets, redirects and CONNECT destinations. These controls are meaningful but do not close F-01/F-02.

### Potential risks, not confirmed vulnerabilities

- Standalone API timeout is cleared after headers at `api-test-service.ts:251`, before `body.text()` at line 257; body reading is not bounded by that application deadline or preview length. Slow/large-body resource exhaustion needs a separate bounded regression. Undici may impose its own timeouts; indefinite hanging was not demonstrated.
- Standalone API delivery lacks the workflow branch's atomic child claim (`api-test-service.ts:130,160`). Duplicate-request behavior after redelivery needs fault-injection verification, especially for mutation methods. No duplicate billable execution was induced.
- Pattern-based repair and AI prompting cannot provide full semantic or prompt-injection safety. New imports/configuration code and existing dangerous code need the runtime boundary in F-01, not just proposal filters.
- QE detail trusts linked task run IDs more directly than the public API resolver. No cross-project mismatch was present in the inspected representative run; a deliberately corrupted link was not inserted. Add a defensive project predicate and contract test if not already covered elsewhere.
- Snapshot files and evidence paths are local filesystem assets alongside DB metadata. Backup/restore consistency, multi-replica shared-volume behavior, retention and disaster recovery were not tested. No claim of evidence loss follows from a virtual OperatorArtifact path: several artifacts store their content in `metaJson`, not a same-named JSON file.
- Comprehensive authorization coverage across all legacy aliases, concurrent quota correctness, schema rollout/backward compatibility and every editor control were not newly executed. Existing tests and prior RC reports reduce uncertainty but are not a blanket acceptance guarantee.

### Operational limitations

No authenticated browser account, enabled local public API or authorization to create DB fixtures was used. Live machine API acceptance tests create organizations/projects/keys/results; they were intentionally not run. No Railway/GitHub health, production flags or deployed SHA was investigated in this local audit. Existing RC production-impact work was local only. Specialized-agent/model/provider failures remain unverified.

## E. Representative execution traceability

This is an **existing local Bes QE run**, not the earlier production TestMind run `cmwxkwdo4000cmn22gfpqivqp`. They must not be conflated.

- OperatorJob: `cmx5a53jk00297k5oh1qkj2ky`, `type=qa`, autonomous QE, final `partial`.
- Project: `cmtg6qk1100017kpkvvxk2eyk`; authorized input/base URL in stored context: `https://www.bes-app.com`.
- DB suite context: `cmwunxscy00017kwgs8amk30g`. Generated storage suite ID is a different namespace: `playwright-ts-user_36fE7NhJd4BiVLk3EXpdpVh7J4m`.
- Stages: input, discovery, plan and generate succeeded; execute and repair partial; review succeeded. Task rollup links exactly the three TestRuns below.
- Generated manifest is OperatorArtifact `cmx5a60px00407k5ozphz6r7b`, path `qe/<jobId>/generated-suite.json`, content in `metaJson`. It identifies project, autonomous run, storage suite, spec paths and dependencies.
- Exact run filesystem root: `testmind-generated/playwright-ts-user_36fE7NhJd4BiVLk3EXpdpVh7J4m/cmtg6qk1100017kpkvvxk2eyk/qe-runs/cmx5a53jk00297k5oh1qkj2ky/`.
- All 20 listed specs and 18 listed dependencies exist. Specs: `forgot-password.spec.ts`, `home.spec.ts`, `login.spec.ts`, `register.spec.ts`, plus `qe/{contacts,covert-messages,decoy-settings,emergency,evidence,forgot-password,home,journal,login,messages,pin-setup,profile,register,resources,safety-plan,setup}.qe.spec.ts`.
- Dependencies: `qe/fixtures.ts`, the 16 corresponding `qe/pages/*.page.ts` modules, and `qe/qe-manifest.json`. These are storage-suite-relative manifest paths; resolving them directly under `testmind-generated` without the storage suite prefix is incorrect.
- Eleven screenshot artifact paths were checked; all eleven exist. Plan files also exist under `testmind-reports/qe/<jobId>/`. No evidence or revision was altered.

### Counts: different denominators, not interchangeable

| Measure | Stored evidence |
|---|---|
| Frozen QE plan | 49 scenarios: 37 ready, 12 blocked-auth; risk 41 safe, 7 sensitive, 1 destructive |
| Legacy discovery plan | 7 cases, all 7 existing, 0 new; this is not the expanded QE scenario count |
| QE generator | 25 tests across 16 QE specs; 34 files including 18 dependencies; 12 not-generated entries |
| Whole discoverable run suite | 20 specs, including four legacy/generated route specs; 18 support files |
| Generation-stage scenario accounting | 25 generated + 12 existing + 12 blocked = 49 |
| Initial execution | 26 cases: 25 passed, 1 failed |
| Targeted repair verification | 1 case: 0 passed, 1 failed |
| Full verification | Same 26 unique cases: 25 passed, 1 failed |
| Across all executions | 53 result rows, 26 unique TestCase IDs, zero cross-project TestCase references |
| Stored scenario outcome accounting | 27 passed + 2 failed + 20 blocked = 49; multiple scenarios can map to one result |

The six excluded titles in the execute checkpoint cover three script/markup scenarios, one account criterion and two legacy form-submit tests. Thus generated/available tests and selected execution tests differ intentionally. Initial and final summaries retain the Bes base URL and classify the failure as `assertion`, not setup.

**Historical limitation:** this frozen December 1 plan has zero `assurance:'weak'` scenario labels. Its passed coverage includes anonymous redirect-based checks, and 27 passed scenarios exceed the 25 passing unique cases. The current December 2 source adds deduplication/weak-assurance handling and focused tests passed, but it does not retroactively relabel this frozen plan. Do not interpret the old “passed” scenario count as 27 independently verified business behaviors or claim this old artifact proves the current generator. No historical data was rewritten.

### Requirement → scenario → source → result → evidence

| Requirement/behavior | Scenario/source | Execution/result/finding |
|---|---|---|
| Invalid email produces validation | Story `5819c53dde07`, criterion `ac2`; scenario `2ce63bfa1747`; `qe/login.qe.spec.ts` | Initial result `cmx5b9aab00137k74zchyhbx5` passed; generation and execution-result metadata preserve all IDs |
| Registration fields visible | Same story, `ac1`; scenario `3ec00130ac1b`; `qe/login.qe.spec.ts` | Initial result `cmx5b9aae00167k74cxivxbwt` passed; source mapping is explicit, but adequacy of this historical criterion/location was not re-observed |
| Anonymous contacts access | Scenario `31173381cd8b`; `qe/contacts.qe.spec.ts` | Result `cmx5b9a9s000i7k74zogqhlaw` passed; historical assurance limitation above, not proof of server-side authorization |
| Legacy login submit | `login.spec.ts`; TestCase `cmx5b9a9o000e7k74o292dtc4` | Initial failure `cmx5b9a9p000f7k7443g7ywdi`; targeted failure `cmx5ba29i003i7k741igmobpm`; final failure `cmx5bauc800427k743jkhnq83` |
| Repair must preserve intent and evidence | Healing attempt `cmx5b9emj00397k74ip6ogji2` | Status failed; originalSpec/repairedSpec/diff all present; `response.rollback` records restoration at `2026-12-01T23:11:48.781Z` |
| Signed-in flows require approved credentials | 12 blocked-auth plan scenarios | Not generated/executed as authenticated verification; blocked is not a pass |

Actual execution records:

1. Initial: `cmx5b8o4300037k74fsddbazc`.
2. Targeted verification: `cmx5b9ikz003f7k74xqgjac00`.
3. Full verification: `cmx5ba6hc003q7k74tupai1if`.

`AutonomousQePage.tsx:788` derives stage run IDs from task/artifact links; line 872 opens `/test-runs/<artifact.testRunId>`. `OperatorPage.tsx` similarly uses `task.testRunId`. No “most recent run” substitution was observed in these inspected links. Authenticated clicking/download remains unverified. The representative data demonstrates preserved linkage, not a universal proof that no older contaminated records exist.

## F. Observability and monitoring

### Implemented and observed

- Fastify structured request/response logs include request ID, method/path and response status (`index.ts:89,111`). Storage roots are logged at startup. Worker logs, stage outcomes/checkpoints, run summaries, failure-intelligence artifacts and repair revisions provide useful diagnosis anchors.
- Local DB and Redis were independently reachable. Redis returned PONG and 21 clients. At the sampled instant there was one blocking consumer for each of eight queues: allure-generate, self-heal, test-runs, operator-jobs, security-scan, schedule-trigger, evaluation-runs and api-tests. No duplicate blocking consumer was observed; this is not a lifetime guarantee.
- Sample queue wait/active/delayed counts were zero for operator-jobs, test-runs and self-heal. Retained failed sets were respectively 21, 88 and 1,784. These are retained historical failures, not newly failed work during the audit.
- UsageReservation was empty; no stale pending reservation was found. That does not demonstrate working quota accounting on org-owned traffic.
- Local migration history includes the December 1 licensing, organization-invite and webhook migrations. No migration was applied or rolled back here. Fresh-schema parity is reused RC evidence only.

### Observed inconsistencies and gaps

- DB contained 135 `running` OperatorJobs: 134 Autonomous Dev jobs with null `startedAt` (22 created over 24 hours earlier), plus one legacy non-QE QA job. The QA job `cmn4we71n003s7k0osmbmc6o3` has `startedAt=2026-03-24T18:00:26.513Z` and an earlier nonnull `finishedAt=2026-03-24T17:50:24.739Z` despite status running. These are inconsistent historical states; provenance/fixture status and originating writer were not established. Do not call all 135 current orphaned production jobs.
- `/health` is unconditional `{ok:true}` (`index.ts:464`): liveness only, not DB/Redis/worker/readiness proof. This audit checked dependencies separately; dependency-outage behavior was not injected.
- QE recovery runs by default (`operator-worker.ts:3104`), workflow recovery exists, but periodic usage/outbox reconciliation and webhook delivery need configured intervals (`runner/scheduler.ts:10,30`). Their presence in source does not establish operational scheduling.
- Recovery of paused/blocked QE candidates deserves an approval/hold-preservation test; no unauthorized resume was observed or induced.
- End-to-end correlation is mainly task/job/run IDs and artifacts, with mixed console and structured logs. An operational alert pipeline, centralized exception tracking, queue-age/heartbeat SLOs and cross-service latency/error dashboards were not demonstrated. AI token/cost visibility was not validated against provider billing.
- Diagnosis is possible for the representative run without unrelated result searches, but stale state, opt-in recovery and fragmented logs prevent acceptance of unattended operational reliability. Historical weak-assurance reporting also needs clear provenance in release decisions.

## G. Prioritized remediation roadmap — recommendations only

### P0 — Before broader production acceptance

1. Close F-01 at the Node process/environment/network boundary; retain the existing worker and reporting contracts. Until verified, limit execution to explicitly trusted code and operators.
2. Route standalone API execution through existing outbound checks (F-02), fail closed on unsupported session injection (F-03), and apply existing secret redaction uniformly (F-04). These should be small, independent corrections, not a new API engine.
3. Separate authoritative complete final-result aggregation from bounded presentation (F-05); prove late failures cannot yield a passing CI gate.

### P1 — Reliability and enterprise readiness

1. Fix actor-mode ordering in admission (F-06) before enabling commercial machine execution under all supported rollout modes.
2. Add bounded response-body handling and duplicate-delivery tests to standalone API execution; do not infer safe retries for mutating methods.
3. Provide dependency-aware readiness and worker/queue age alerts. Establish and verify outbox reconciliation/webhook dispatch ownership, intervals and restart behavior without changing unrelated rollout flags.
4. Investigate stale running rows read-only first; distinguish fixtures from genuine incidents and request separate approval for any reconciliation/backfill.
5. Display historical plan/generator/assurance provenance, separate scenario coverage from unique tests/attempts, and explicitly mark capped UI results. Preserve historical evidence rather than silently rewriting it.
6. Complete a signed-in, bounded browser acceptance pass and authorized disposable-DB machine API/worker fault-recovery tests. Keep no-AI/no-external-write fixtures where possible.

### P2 — After the release blockers

1. Improve common job/task/run correlation, latency/retry/AI-cost dashboards and searchable failure taxonomy.
2. Update architecture/status documentation where SDK/webhooks are still described as planned despite implementation. Make configured versus implemented status visible.
3. Document standalone API chaining/extraction limits and supported authentication precisely; expose unsupported capabilities honestly.
4. Address previously documented Windows drive-letter-case trace-download limitation (RC O9) with a focused path test; not reproduced here.

## H. Acceptance summary and reproducibility

### Tests actually executed

All commands below ran locally. For test commands, PowerShell captured output and printed the final TAP summary; exit codes were preserved. No full regression suite ran.

| Command / working directory | Result | What it demonstrates |
|---|---|---|
| `node --import tsx --test --test-concurrency=1 src/lib/qe-plan.test.ts src/lib/route-evidence.test.ts src/ai/core/repair-policy.test.ts src/testmind/suite-sync.test.ts src/lib/outbound-policy.test.ts src/lib/egress-proxy.test.ts` — `apps/api` | 46/46, 0 failed/skipped; ~52.2 s | Planning, route evidence, repair intent, real temporary-file dependency synchronization/Playwright listing, outbound policy and real browser proxy fixtures |
| `node --test tests/workflows/autonomous-baseline.test.mjs tests/workflows/adapters.test.mjs tests/workflows/final-blockers.test.mjs` — repo root | 51/51, 0 failed/skipped; ~4.1 s | Actual production modules with in-memory adapters: autonomous flow, project checks, child claims/checkpoints, evidence gates, generator failures |
| `node --test tests/workflows/engine.test.mjs` — repo root | 21/21, 0 failed/skipped; ~0.65 s | Graph execution/control/limits/cancellation with mocked persistence |
| `node --import tsx --test src/testmind/generated-suite-access.test.ts src/runner/node-test-exec.policy.test.ts src/runner/operator-qa-policy.test.ts` — `apps/api` | 6/6, 0 failed/skipped; ~0.55 s | Project-path normalization, external/local webServer decision, authorized URL precedence and setup-failure policy |
| `node --import tsx --test packages/sdk/test/client.test.ts packages/sdk/test/webhooks.test.ts` — repo root | 11/11, 0 failed/skipped; ~0.43 s | SDK contract and webhook authentication/replay tests; not a live authenticated API |
| `node --import tsx .tmp/acceptance-audit-2026-12-02/verify.mjs` — repo root | Exit 0; three probes reproduced F-01 through F-05 | One real runner/spec/proxy subprocess; standalone API with real local HTTP and in-memory DB; result-cap service logic with 5,001 fixtures. Successful reproduction is **not** a security pass. |
| Machine-admission VM probe, `node --input-type=module` stdin — repo root | `metered:false`, no block, entitlement resolver not called | F-06; actual `admitInTx`, fake organization-owned job, service root actor and mode override `off` |
| Clean Playwright browser — GET/HEAD only to localhost | Four routes loaded; no page errors; external Clerk origin blocked by audit guard | Landing/shell smoke only. External block was intentionally induced, not reported as a product defect. |
| Read-only DB / filesystem / Redis probes | Completed | Representative run trace, source/dependency/artifact existence, local migrations, stale status and queue/consumer snapshot |

The machine-admission reproduction uses the existing `tests/workflows/operator-harness.mjs` `loadTs` function with stubbed Prisma/entitlement modules, a queued `operator_job` in project `p`/org `org`, `metering:{kind:'root',actor:{type:'service',id:'principal'}}`, and `{modeOverride:'off',resolve:...}`. This isolates the early return without any database writes.

Audit-only fixtures are retained under ignored `.tmp/acceptance-audit-2026-12-02/`: `verify.mjs`, `playwright.config.mjs`, `node-boundary.spec.cjs`, and runner-generated `node-boundary-results.json`. They contain no application credentials. Existing test harnesses use disposable temporary files; none targeted curated/generated historical suites.

### Previous evidence reused, not rerun

Source: [RC-2026-12-01](../release/RC-2026-12-01.md), sections 9 and 11a; [local acceptance checklist](../release/LOCAL-ACCEPTANCE-CHECKLIST.md).

- December 1 API regression: documented 769/769. Final December 2 run: **782/783**, followed by a documented wrong-secret fixture correction and 16/16 in five consecutive reruns of that file. Do not restate this as a new clean 783/783 execution.
- Workflow regression: documented 215/215; SDK/CLI 19/19; Python/CI-template tests passing; API/web/SDK type-checks clean; frozen lockfile check and 61-migration schema parity documented.
- Real-worker suite: documented four tests, three pass and one intentional failure, correct quality gate and downloaded evidence. Worker policy refusal: documented outcome error/CLI exit 6 and no browser. Real-worker QE: documented nine generated tests, five pass/four fail, six executions, evidence downloads and zero forbidden fixture hits through the tested browser path.
- Final API/web Docker images were documented built locally, not deployed. Production flags/impact were not verified by that evidence.
- These reports support avoiding an unnecessary full rerun. Their existence does not prove the complete current dirty tree is identical to a formally versioned release artifact, and their browser-egress tests did not cover F-01's Node bypass.

### Remaining acceptance blockers / untested workflows

F-01–F-05 require correction and targeted re-verification before general production acceptance. F-06 must be fixed or the incompatible configuration explicitly prohibited before commercial machine execution. Signed-in browser actions, live multi-tenant auth matrices, new model-driven QE/repair, authenticated machine submission, destructive/mutation workflows, webhook dispatch, crash/restart/Redis-loss injection, backup/restore, production migration/configuration and deployment health remain unverified.

No source-code remediation was made. Only this report and ignored audit fixtures/results were added. Existing generated tests, curated projects, revisions, results, Copilot/evaluation work and production records were not edited by this audit. The 716 usable baseline file hashes matched, and `git diff --check` passed (pre-existing LF/CRLF and sandbox Git-ignore access warnings only). This is not a full runtime-data integrity snapshot. No changes to the roadmap are authorized by this report; stop here pending explicit approval.
