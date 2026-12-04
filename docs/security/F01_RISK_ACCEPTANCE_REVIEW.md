# F-01 risk acceptance review and decision record

Decision date: 2026-12-03  
Decision owner: TestMind product owner  
Implementation status: documentation only  
Finding status: **OPEN — confirmed and not remediated**

## Decision

Preserve the existing production execution architecture and runner behavior. Pause the standalone sandbox, Railway/Modal broker, isolated-executor integration, and other F-01 infrastructure work pending evidence and explicit authorization. Do not modify the runner, workers, Playwright adapters, BullMQ, autonomous workflows, orchestration, Prisma schema, API behavior, database, or production configuration as part of this review.

This is an **interim risk-treatment decision**, not evidence that the risk is acceptable and not approval for untrusted execution. Documentation does not provide process isolation. A formal acceptance, if the organization chooses one, still requires an accountable approver, defined operating scope, compensating controls verified in the deployed environment, an expiry/review date, and explicit acknowledgement of the residual impact.

## Context

The production runner has historically been fragile when modified, and preserving production behavior is a product requirement. A separate local isolation prototype exists as reference evidence, but integration and infrastructure feasibility work are paused. The existing API, PostgreSQL/Prisma data model, Redis/BullMQ queues, autonomous agents, workflow engine, result persistence, reporting, and deployment topology remain unchanged.

The current evidence establishes:

- `runTests` executes Node/Playwright work as a normal host subprocess and inherits the platform process environment.
- A browser proxy does not constrain direct Node HTTP/fetch/raw sockets, imported configuration, hooks, dependencies, or subprocesses.
- A synthetic fixture using the actual runner read a synthetic inherited canary and sent it to a loopback sink without traversing the browser proxy.
- An authenticated owner can write arbitrary source to an owned curated suite and select it through the human run route.
- No real credentials, PII, production endpoints, or customer data were used; no production breach is claimed.

See [`TEST_EXECUTION_THREAT_MODEL.md`](./TEST_EXECUTION_THREAT_MODEL.md) and [`EXECUTION_TRACEABILITY.md`](./EXECUTION_TRACEABILITY.md).

## Options considered

| Option | Decision in this review | Reason |
|---|---|---|
| Modify/harden the existing runner | Not authorized | Conflicts with the preservation directive and still cannot turn environment filtering or a browser proxy into a complete hostile-code boundary. |
| Integrate the local isolated executor | Paused | Would require an approved integration and infrastructure decision. No production behavior change is authorized. |
| Add a Railway/Modal/external broker or per-run sandbox | Paused | Infrastructure feasibility, target-only egress guarantees, cost, rollback, and operational ownership require a separate decision. |
| Document current exposure and controls | Selected | Establishes reachability, provenance, gaps, and residual risk without changing runtime behavior. |
| Mark F-01 fixed | Rejected | The host process, environment, filesystem, network, and descendant permissions are unchanged. |

## Reachability finding

The 2026-12-02 reproduction alone demonstrated the subprocess weakness, not the entire authenticated request chain. Current source inspection finds a reachable chain:

```text
authenticated project owner
  -> create owned CuratedSuite
  -> write arbitrary source within that suite
  -> request /runner/run with project/suite/file
  -> existing host runTests subprocess
  -> inherited environment + host filesystem/network/process permissions
```

Accordingly, F-01 is not classified as an internal-only theoretical weakness. It is an authenticated, owner-authorized attack path if the curated-suite execution route is customer available. Authentication, ownership, opaque IDs, rate limiting, and evidence redaction reduce exposure but do not isolate execution.

This review does not claim unauthenticated RCE, successful production exfiltration, cross-tenant compromise, or a historical incident.

## Existing controls relied upon

- Human authentication and project-owner authorization.
- Machine API disabled by default; when enabled, bearer-key, scope, organization, project-grant, licensing, rate-limit, and audit controls.
- Project-scoped suite writes with traversal protection.
- Run/result/artifact access through the run's owning project.
- Browser target checks/proxy for browser traffic.
- Secret encryption at rest, redacted evidence, and omission of the spawn environment from logs.
- Structured autonomous QE inputs and stronger actor/task/artifact traceability.
- Repair approval, staging, verification, authorization recheck, and guarded publication.
- Application timeouts/cancellation and licensing admission.

These are mitigating controls only. The decision must not describe them as process isolation.

## Traceability and authorization gaps accepted for investigation, not resolution

1. Direct human runs do not durably populate the available actor fields or record a Clerk request/session correlation.
2. Curated source edits have no immutable revision/digest or general audit event.
3. A run does not store an immutable manifest of all executed source/config/hooks/dependencies and safe credential categories.
4. Common successful BullMQ jobs are removed and are not a durable execution ledger.
5. `/runner/run` does not bind `suiteId` to the already-authorized project.
6. Existing absolute-path selection and global curated fallback weaken filesystem/project selection boundaries.
7. The general worker and result persistence rely on caller/publisher consistency for some project/run pairings.
8. Direct runs decrypt and inject all project secrets, while the run record does not safely enumerate the exposed credential references/categories.
9. Generation-form credentials are assigned to process-global environment entries, creating unverified lifetime and concurrency risk.
10. Production flags, environment contents, network reachability, filesystem mounts, worker identity, and centralized log retention remain unverified.

No correction is implemented by recording these gaps.

## Risk assessment

| Dimension | Assessment | Justification |
|---|---|---|
| Likelihood | **Medium for deliberate abuse by an authenticated/compromised project owner** | The ordinary product workflow admits owner-authored source, but authentication/project ownership and malicious intent or account compromise are required. Actual production egress and secret categories were not inspected. |
| Likelihood | **Low for prompt-injected generation or cross-project selection, pending evidence** | Runtime capability exists, but successful model/dependency injection and discoverable foreign suite/path selection were not reproduced. |
| Confidentiality impact | **Critical** | Credible exposure includes platform credentials and worker-reachable services, potentially extending beyond one project. Actual production contents are unverified. |
| Integrity impact | **High** | Host-accessible files, repositories, artifacts, internal services, and evidence may be affected within the execution account's permissions. |
| Availability impact | **High** | Child processes lack a verified hard per-run CPU/memory/PID/disk boundary; worker disruption is credible. |
| Tenant-isolation impact | **High, exploit unverified** | Suite/path binding gaps and shared host permissions exist, but no cross-account runtime disclosure was attempted. |

These qualitative ratings are reasoned categories, not invented probabilities.

## Operational decision and limitations

Under this interim decision:

- Existing behavior continues unchanged for tests explicitly classified and operated as trusted internal code under the documented threat model.
- No statement in this review authorizes enabling public or otherwise untrusted code execution.
- Generated code cannot be assumed safe merely because it came from a constrained workflow.
- Redaction, environment allowlisting proposals, source scanning, and browser proxies must not be represented as an isolation boundary.
- F-01 remains a blocker for a general claim that TestMind safely executes hostile or mutually untrusted tenant Node code.
- This review alone is insufficient to declare the platform ready for controlled production deployment; deployment-specific identity, network, secret, topology, data-retention, and operational controls require verification.

## Evidence needed before a later treatment decision

The smallest evidence-focused next phase, requiring separate authorization, would be:

1. Verify production route exposure and classify every source origin as trusted, generated, repository-supplied, machine-selected, or user-authored without inspecting source secrets or customer data.
2. Verify category-only platform environment exposure, worker OS identity, filesystem mounts, network destinations, and infrastructure-level egress controls using synthetic canaries only.
3. Run an authenticated local synthetic end-to-end fixture through suite creation, content write, run admission, actual worker execution, and result persistence; do not use real credentials or production targets.
4. Add a synthetic authorization test for foreign `suiteId`, absolute selected paths, curated fallback, queue payload/run mismatch, and persistence run/project mismatch before making cross-tenant exploit claims.
5. If isolation work resumes, require a fail-closed path with no silent fallback to the host runner for untrusted/generated work, feature flags, staged rollout, telemetry, and a tested rollback that restores trusted-only existing behavior.

None of these steps is authorized by this documentation task.

## Review triggers

Reopen this decision before any of the following:

- public API or untrusted execution is enabled;
- curated-suite editing/execution is offered to a broader customer population;
- autonomous generation, dependency installation, or repair verification is treated as untrusted;
- worker environment, network topology, deployment identity, or shared storage changes;
- a credential exposure, unexplained outbound connection, cross-project artifact, or worker escape signal is observed; or
- the product owner authorizes an isolation backend or changes the trusted-code threat model.

## Final disposition

**F-01 is not accepted as fixed and has not been remediated.** The current decision preserves production execution behavior and defers architecture changes while documenting a confirmed, authenticated-reachable isolation risk. No source implementation, production setting, database, Docker volume, queue, or deployment configuration was changed by this review.
