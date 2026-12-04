# TestMind platform architecture: licensing, service principals, integration API

Audience: TestMind engineering and the reviewers of this change. Last updated 2026-12-01.

## Status taxonomy

Every capability in this document carries one of these labels:

| Label | Meaning |
|---|---|
| **Planned** | Designed here; no code. |
| **Implemented locally** | Code exists in this repository and type-checks. |
| **Tested locally** | Automated tests pass against a local Postgres/Redis. |
| **Production-ready** | Reviewed, deployed behind its flags, enforced and observed in production. **Nothing in this document is production-ready yet.** |

## 1. Current architecture (assessment)

| Area | What exists and is reused | Gap that blocked embedding/licensing |
|---|---|---|
| Identity | Clerk (`getAuth`) on every human route | No machine identity |
| Project authorization | `project.ownerId === userId` (`lib/project-access.ts`, `lib/run-access.ts`); Operator jobs `requestedBy === userId` | Per-user only. Organizations existed (`OrganizationMember` owner/admin/member/viewer) but only `routes/orgs.ts` read them. |
| Work entry | About 30 call sites (routes, scheduler, workflows, Jenkins, CI entrypoint, agent orchestrator, workers) start work through `runner/queue.ts`. Two in-process executors run tests without a queue: `POST /runner/run` and `GET /tm/run/stream`. | No shared admission or entitlement point |
| Plans/billing | `PlanTier` on User and Organization; `config/plans.ts` limits; Stripe client (`lib/stripe.ts`) | No signed licenses, editions, seats, metering ledger or offline verification |
| Machine access | `routes/ci.ts` project `CI_API_KEY` (security scans only) | Not org-scoped, no scopes. Left unchanged. |
| Audit | Project-scoped `AuditLog` | No organization-level trail |
| Engine | Autonomous QE (`runner/qe-orchestrator.ts`, `operator-worker.ts`), Playwright/pytest/Python adapters, dependency-aware self-heal, Application Brain, artifact policy | Reused unchanged |

## 2. Target architecture

```
 SDKs / CLI / CI templates (Planned)
        |  HTTPS, Authorization: Bearer tm_<prefix>_<secret>
        v
 +------------------------- Control plane (apps/api) --------------------------+
 |  Clerk UI routes (unchanged)            /v1 public API (flag-gated)          |
 |   + central job-access rule              auth -> scope -> license/feature    |
 |     (human oversight of service jobs)    -> rate limit -> zod -> scoped      |
 |                                          resolver (org+grant+perm, 404)      |
 |                                          -> idempotency -> service -> audit  |
 |  Licensing core: Ed25519 license tokens, entitlement resolver (grace/outage),|
 |  metering ledger + counters, reconciliation, seats, org audit                |
 |  Single admission gate: lib/licensing/admission.ts                           |
 +----------------+--------------------------+-----------------------------------+
                  | transactional outbox     | in-process executors also admit
                  v                          v
        runner/queue.ts (only place queues are written) ---> BullMQ workers
        (run, operator, self-heal, security, API test, evaluation, agent sessions)
 Postgres (Prisma) | Redis | artifact storage roots
```

Deployment modes: see `docs/enterprise/DEPLOYMENT.md`. Commercial packaging: see `docs/commercial/DISTRIBUTION_PLAN.md`.

## 3. Data model (additive migration `20261201170000_platform_licensing_service_principals`)

Tested locally. Nine new tables, plus nullable `actorType`/`actorId` columns on `OperatorJob` and `TestRun`. No drops and no backfill.

| Model | Purpose |
|---|---|
| `License`, `LicenseActivation` | Org license (edition, status, seats, window, grace, overrides, token hash, key id); self-hosted activations and the cached last-good validation |
| `ServicePrincipal`, `ServicePrincipalProject`, `ApiKey` | Machine identity: one org, explicit scopes, per-project permissions (`read`/`execute`/`repair`/`manage`), rotatable hashed keys |
| `UsageReservation` | Metering **ledger** and **transactional outbox**. Unique per (org, metric, `sourceType:sourceId`). |
| `UsageCounter` | Per-org, per-metric monthly counter; a recomputable cache of the ledger |
| `IdempotencyRecord` | Per-principal idempotency keys with request hash and stored response |
| `OrgAuditEvent` | Org-scoped append-only audit (licenses, principals, grants, keys, entitlement decisions, API mutations, anomalies, orphans) |

## 4. Identity and authorization

- **Service principals (Tested locally).** A machine caller is a `ServicePrincipal` of exactly one organization, never a human.
  - Work it starts has `actorType = "service"`, `actorId = principalId` and `requestedBy = null`.
  - API keys are credentials of the principal: `sha256(pepper:secret)` is stored, and the secret is shown once.
- **Scoped resolver (Tested locally).** `lib/authz/scoped-resources.ts` maps every direct or indirect ID (project, job, QE run, test run, test result, artifact, events) to its owning project. It then requires `project.orgId === principal.orgId`, a grant, and the permission.
  - Missing and forbidden resources return the same `404 not_found` body.
  - User-owned projects (`orgId = null`) are never machine-reachable.
  - Detaching a project from its org revokes machine access immediately.
- **Human oversight (Tested locally).** `lib/authz/job-access.ts` keeps the existing rules for human-created jobs exactly. For service-created jobs it adds the project owner and org owners/admins, so they can see and approve the gates that service work waits on.
  - Switched call sites: `routes/operator.ts` (list, get, approvals list/approve/deny), `routes/operatorQe.ts` (QE run access, list, PR proposals), `lib/copilot/data.ts`.
  - Not switched, intentionally: the dev-agent, Jenkins, QA agent and workflow routes. Service principals cannot create those job types.
- The kill switches (`TM_AUTONOMOUS_QA_ENABLED`, `SELF_HEAL_ENABLED`, the code-fix flag, approval gates) apply to machine callers too. Approval gates are never auto-approved for service principals.

## 5. Licensing and metering

- **License credential (Tested locally).** `tmlic1.<b64url payload>.<b64url Ed25519 signature>` (`lib/licensing/token.ts`, `node:crypto`, no new dependencies). Verifiable offline with `TM_LICENSE_PUBLIC_KEYS`.
- **Entitlements (Tested locally).** `lib/licensing/entitlements.ts`.
  - Hosted: the newest `License` row decides (active / grace / expired / suspended / revoked).
  - Self-hosted: the installation token must verify and match. Optional online revalidation catches revocation. During an outage the last good result is honoured for `graceDays`, after which only new work is refused.
  - Unlicensed orgs fall back to their `PlanTier` (today's limits, no seat cap) and get no machine API access.
- **Mode.** `TM_LICENSING_MODE=off|observe|enforce`, default `observe`, applies to existing human and system paths. `/v1` always enforces.
- **Single admission gate (Tested locally).** `lib/licensing/admission.ts`.
  - **Coverage:** every work-starting function in `runner/queue.ts` and both in-process executors call it. A static test fails the build if any other file writes to a queue.
  - **Attribution:** explicit `root | child | resume` at every call site.
    - A child claim must reference an admitted root in the same project; otherwise it is counted as a root and audited (`metering.attribution_anomaly`).
    - Children and resumes are never blocked mid-flight.
  - **Atomicity:** the ledger row uses `ON CONFLICT DO NOTHING` (duplicates and BullMQ retries count once). The counter uses a conditional `UPDATE … WHERE reserved+committed+units <= limit`, which serializes on the counter row, so concurrent requests cannot over-issue.
  - **Outbox:** the publication spec is stored on the reservation in the same transaction. For `/v1`, that is also the transaction that creates the work row and the idempotency record.
    - Legacy paths compensate (release) when a publish fails.
    - The `/v1` path leaves the entry pending, and the reconciler republishes it.
- **Reconciliation (Tested locally).** `lib/licensing/reconcile.ts` and `scripts/reconcile-usage.ts`:
  - republishes pending outbox entries (same BullMQ jobId, so idempotent);
  - settles `reserved` to `committed` or `released`;
  - reports orphan sources without running them;
  - recomputes counters under a row lock.
  - **Scheduling:** opt-in via `TM_USAGE_RECONCILE_INTERVAL_MS` (>= 60000) in the existing scheduler process; off by default. The script works on demand.
- **Seats (Tested locally).** `lib/licensing/seats.ts` counts members plus pending invites under a per-org advisory lock (`routes/orgs.ts` invite).
- **Administration (Tested locally).** `lib/licensing/admin.ts` and `scripts/license-admin.ts`.
  - TestMind operators issue, renew, suspend, reactivate and revoke licenses, and activate tokens on self-hosted installs.
  - Org owners/admins manage principals, grants, keys and the audit view through `routes/orgPlatform.ts`.
- **Billing.** No payment processing was added or enabled. A billing provider would map subscription events to `issueLicense` / `renewLicense` / `setLicenseStatus` (**Planned**).

## 6. Public API v1

Tested locally. Disabled unless `TM_PUBLIC_API_ENABLED=1` and `TM_API_KEY_PEPPER` is set. The contract is `apps/api/openapi/v1.json`, and a parity test checks it against the registered routes. Endpoints:

- **Projects:** list, get
- **Requirements:** import
- **Knowledge, coverage, defects:** read
- **Analysis and QE runs:** analyses (plan review), QE runs, get / cancel / pause / resume
- **Suite executions:**
  - start, get, cancel, retry;
  - results (JSON and JUnit);
  - evidence references;
  - polling events;
  - authorized repair requests (through the dependency-aware self-heal gate).
- **Licensing:** entitlements, license validation

Errors use the envelope `{error:{code,message,requestId}}`. Every response carries the header `TestMind-Api-Version: 2026-12-01`. Rate limiting is per principal (429 with `Retry-After`). Work-creating POSTs require `Idempotency-Key`.

## 7. Next pass (Planned, not built)

Webhooks (HMAC-signed, replay-protected, outbox delivery); TypeScript SDK; CLI with quality gates, JUnit and exit codes; Python SDK (stdlib only); CI templates (GitHub Actions, GitLab, Jenkins, Azure DevOps, generic). Universal integration is **not complete** until these pass end-to-end validation.
