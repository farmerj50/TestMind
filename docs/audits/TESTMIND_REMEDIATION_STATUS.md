# TestMind remediation status

Last updated: 2026-12-04 (repair-safety false-positive correction)

This is the compact handoff for the current dirty working tree. Preserve all source changes, runtime data, and historical test results. No commit, deployment, production write, database recreation, or Docker-volume mutation has been authorized or performed.

## Current finding status

| Finding | Status | Evidence / completed change | Remaining risk / next action |
|---|---|---|---|
| F-01 Node execution isolation | **OPEN** | Current inspection still finds `...process.env` and ordinary host subprocess execution in `apps/api/src/runner/node-test-exec.ts`. The browser proxy does not constrain Node `http`/sockets or imported configuration. | Do not introduce a new runner architecture without compatibility review. Keep untrusted/generated Node execution out of controlled production; next assess a scoped, compatible isolation design and explicit trusted-code admission boundary. |
| F-02 standalone API outbound enforcement | **FIXED** | Existing remediation routes standalone requests through `runner/api-test-http.ts`, validates the target, pins enforcement through the egress proxy, refuses automatic redirects, bounds response size/time, and enforces selected-environment origin. | Production policy/configuration remains deployment-sensitive; retain connection-boundary tests. |
| F-03 API authentication-session handling | **FIXED** | API cases with `authSessionId` now fail closed before session lookup or HTTP because no supported credential adapter exists. | Authenticated standalone API testing remains intentionally unsupported until a scoped injection contract is designed. |
| F-04 API evidence secret redaction | **FIXED** | Standalone evidence now redacts environment/request/response secrets in headers, previews, assertion values, and errors before persistence, including before preview truncation. | Redaction is defense in depth, not permission to persist arbitrary secrets; keep synthetic canary tests. |
| F-05 complete result aggregation / CI gates | **FIXED** | `public-api/v1/services.ts` now pages through all persisted results in stable `createdAt,id` order before latest-attempt aggregation. Outcome, JSON results and JUnit use the same complete aggregation. Synthetic tests prove a failure after row 5,000 cannot pass and 5,002 equal-timestamp attempts resolve deterministically. | The response contract still returns all final-per-case results and can be large; operational pagination can be added later, but it must remain separate from authoritative gate aggregation. |
| F-06 machine licensing admission | **FIXED** | `licensing/admission.ts` now resolves the root actor and service-specific `enforce` mode before the human-mode `off` early return. A database-backed regression proves service work is metered in `off`, while the existing user/project matrix remains green. | Public API and enforcement flags remain deployment controls; production variable values are not verified here. |
| Shared self-healing safety | **FIXED** | All repair strategies route through shared static safety, approval (for any action execution), isolated staging, exact-case real-worker verification, authorization recheck, journaled compare-and-replace publication, then optional locator promotion. Legacy success writers fail closed. The shared contract preserves semantic objectives and now correctly permits selector-only repairs for direct `page`/`frame` actions and generated click placeholders without permitting changed inputs, action types, navigation targets, opaque evaluation, or approval bypass. | Pattern/AST safety is not formal semantic proof. Generated fill placeholders remain intentionally unrepairable because they contain no authorized value. F-01 still means the verification Node process is not an isolation boundary for hostile code, so controlled fixtures/trusted code only. |

## Tests executed in this continuation

- `node --import tsx --test tests/api-testing/standalone.test.mjs`: **32/32 passed**, 0 failed, about 5.2 s. Covers approved GET/POST/PUT/PATCH/DELETE, denied private/metadata/credentialed targets, production fixture refusal, non-followed redirects, DNS rebinding, auth-session fail-closed behavior, cross-project environment refusal, origin restriction, redaction, timeout/size bounds, and retained workflow behavior.
- `node --test tests/api-testing/result-aggregation.test.mjs`: **2/2 passed**, 0 failed, about 0.34 s. Covers a failing 5,001st result across outcome/JSON/JUnit and deterministic final selection across 5,002 same-timestamp attempts.
- `node --import tsx --test src/lib/licensing/admission.test.ts` from `apps/api`: **12/12 passed**, 0 failed, about 1.63 s against local PostgreSQL. Includes concurrency/quotas, observe/enforce/off, child/resume/idempotency/recovery, seats, user-owned projects, and service-principal enforcement while base mode is `off`. Fixture records were cleaned by the test.
- `pnpm.cmd --dir apps/api exec tsc -p tsconfig.json --noEmit`: **passed** after the F-05/F-06 changes.
- Repair API focus before the final shared-contract change (`repair-safety`, staged repair, durable publication, dependency routing): **37/37 passed**, 0 failed, about 1.48 s. The dependency file touched only synthetic local PostgreSQL fixtures and cleaned them.
- Repair workflow focus (`repair-safety`, strategies, verification target, approval gate): **39/39 passed**, 0 failed, about 5.48 s.
- Shared objective-contract regression: `repair-safety.test.ts` **16/16 passed** and `repair-strategies.test.mjs` **8/8 passed**. A text assertion locator changed from `Email` to `Password` is now rejected before staging.
- Repair-safety false-positive regression: `pnpm.cmd --filter api exec tsx --test src/ai/core/repair-safety.test.ts`: **27/27 passed**, 0 failed. Covers direct action selector changes, direct-to-locator form changes, click-placeholder resolution with approval retained, hover/focus tracking, and seven adversarial declines.
- API TypeScript check after the repair-safety correction: **passed** (`pnpm.cmd --filter api exec tsc -p tsconfig.json --noEmit`).
- Post-change staged/publication/safety regression: **31/31 passed**, 0 failed, about 1.08 s.
- `node --import tsx --test --test-force-exit apps/api/src/ai/core/repair-worker.integration.ts`: **8/8 passed**, 0 failed, about 84.3 s. Actual Prisma + isolated Redis logical DB + BullMQ + spawned real Playwright worker + loopback fixture covered valid exact-case publication/promotion, invalid locator, unapproved click, cancellation, changed original, cross-project refusal, and worker crash/restart recovery. Evidence: `repair-worker-fixture-X6CCxw/` (5 fixture hits, Redis DB 15). The temporary loopback-only, volume-free Redis container was stopped and auto-removed; port 6379 is clear.
- `node --test tests/workflows/autonomous-baseline.test.mjs tests/workflows/adapters.test.mjs tests/workflows/final-blockers.test.mjs`: **51/51 passed**, covering autonomous checkpoints, failure classification, targeted/full verification, requirements/evidence gates, API adapter decisions, and no-test/failed/skipped/error quality gates.
- Planner/route/generator/reporting focus (`qe-plan`, `route-evidence`, generator field/submit, `run-reporting`): **28/28 passed**, including five real-browser fixture cases.
- Final API type-check after the shared self-healing change: **passed** (`pnpm.cmd --dir apps/api exec tsc -p tsconfig.json --noEmit`).
- Current F-01 synthetic reproduction (`node --import tsx .tmp/acceptance-audit-2026-12-02/verify.mjs`): the actual runner exited 0, the loopback sink received the synthetic inherited secret, and browser-proxy stats remained `allowed:0, denied:[]`. The old multi-finding harness then stopped at its now-stale F-02 mock because it does not mock the new `api-test-http` dependency; the F-01 evidence was complete before that harness error.
- TypeScript SDK/CLI gate focus: **16/16 passed**, including fail-on-real-result, default any-failure gate, zero-result infrastructure handling, artifacts and exit codes.
- Portable Python SDK plus GitHub/GitLab/Azure/Jenkins template checks: **12/12 passed**. The two additional bash-wrapper tests were **not verified on this Windows host** because `/bin/bash`/WSL is unavailable (`execvpe(/bin/bash) failed`); their first combined invocation reported 12 passes and those 2 environment failures.
- An initial `node --test tests/api-testing/standalone.test.mjs` invocation failed before collecting product tests because Node cannot import the directly referenced `.ts` transport without the repository's `tsx` loader. The corrected command above passed; this was a test-command issue, not a product failure.
- An early direct-import version of the F-05 test completed its 2 assertions but imported queue modules and kept retrying absent Redis connections; it was interrupted and replaced by the isolated harness command above. No Redis instance or worker was started.

## Local environment snapshot

- Docker Desktop engine is reachable on context `desktop-linux`, server `29.3.1`.
- Required images remain present, including `testmind-api:rc-2026-12-01-local`, `testmind-web:rc-2026-12-01-local`, PostgreSQL, Redis, Playwright, `testmind/runner:dev`, and the pytest sandbox image.
- Docker volumes remain present and were not changed. No Docker containers were running at inspection time.
- Host PostgreSQL is listening on port 5432. No listeners were present on Redis 6379, API 8787, or web 5174, so no application worker or Redis instance was started or duplicated.

## Files relevant to verified F-02/F-03/F-04 remediation

- `apps/api/src/runner/api-test-service.ts`
- `apps/api/src/runner/api-test-http.ts`
- `tests/api-testing/standalone.test.mjs`

## Files changed for F-05/F-06 in this continuation

- `apps/api/src/public-api/v1/services.ts`
- `tests/api-testing/result-aggregation.test.mjs`
- `apps/api/src/lib/licensing/admission.ts`
- `apps/api/src/lib/licensing/admission.test.ts`

## Files changed for shared self-healing safety in this continuation

- `apps/api/src/ai/core/repair-safety.ts`
- `apps/api/src/ai/core/repair-safety.test.ts`
- `tests/workflows/repair-strategies.test.mjs`
- `repair-worker-fixture-X6CCxw/` (retained local integration evidence; exclude from release commit)

## Next actionable task

Await product-owner manual acceptance of the current traceability and repair-safety changes. F-01 remains open and its sandbox/broker/integration work remains paused by product-owner direction; do not enable untrusted/generated Node execution or alter the production runner. After explicit authorization, rerun the final targeted set and only run the full regression when the release candidate is otherwise ready.

## F-01 proposed isolation design - review required before implementation

The smallest compatible design keeps the existing `runTests` request/result, BullMQ worker, Prisma result, artifact and reporting contracts. Only the subprocess backend changes for untrusted/generated Node specifications:

1. Start a short-lived, pinned Playwright runner container as a non-root user with a read-only root filesystem, dropped capabilities, no Docker socket, resource/PID/time limits, an allowlisted environment, a read-only test/dependency bundle, and a separate writable artifact directory.
2. Put the runner on a per-run internal network with no direct host or internet route. A separately controlled egress-proxy sidecar is the only dual-homed component. Browser, `APIRequestContext`, Node `http`/`https`/`fetch`, raw sockets, configuration code, hooks, dependencies and child processes therefore share the same network boundary even when they ignore proxy environment variables.
3. Import the selected Playwright configuration and execute support files inside the container, never in the host worker. Copy only the project-owned dependency closure already used by staged repair, plus reviewed runner support, into the read-only bundle.
4. Preserve an explicit trusted-development host mode only behind a separate opt-in and reject untrusted/machine work if isolation is unavailable. The public API/service-principal path must never fall back to host execution.

Compatibility impact to review:

- Docker becomes a hard dependency for untrusted/generated execution; current host execution remains available only for explicitly trusted local development.
- Existing local `localhost` targets and Playwright `webServer` behavior need an explicit container/network contract. External/public targets are straightforward; host-local fixtures need a proxy-owned bridge and must not expose arbitrary host services.
- Runtime package installation cannot mutate the read-only host checkout. Dependencies must come from the pinned image or an ephemeral, per-run prepared volume; git-repository suites and custom fixtures need dependency-closure validation.
- Cold-start time, image size and disk usage increase; cancellation, timeout, logs, traces and report paths must be mapped back without changing API contracts.
- Docker Desktop/Windows path mapping and Linux CI behavior need separate acceptance cases. No silent host fallback is acceptable.
- Existing generated specs that depend on undeclared files or machine-specific absolute paths will fail closed and need correction.

Required acceptance before changing F-01 to fixed: environment/file canaries; original config, hooks, specs and dependencies attempting `http`, `https`, `fetch`, raw sockets and subprocess escape; browser and `APIRequestContext`; DNS rebinding/redirects; zero connections to denied sinks; approved fixture success; cancellation/crash cleanup; artifact/result compatibility; and real BullMQ worker execution on Windows Docker Desktop and Linux CI.
