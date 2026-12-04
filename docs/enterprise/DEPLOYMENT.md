# TestMind enterprise deployment design

Audience: platform/infrastructure engineers evaluating a self-hosted or dedicated TestMind deployment. Status labels follow `docs/architecture/PLATFORM.md`. This is a **design**: no self-hosted package has been built, published or deployed.

## Components

| Component | Process today | Independently deployable | Status |
|---|---|---|---|
| Control plane (Fastify API, web UI assets, `/v1` integration API, licensing and entitlements) | `apps/api` (`node dist/index.js`) | Yes, built by the root `Dockerfile` | Implemented locally (API + licensing); `/v1` disabled by default |
| Execution workers (Playwright/pytest/Python runs, self-heal, security scans, API tests, evaluations) | BullMQ workers (`pnpm worker`, `runner/worker.ts`, `operator-worker.ts`, `self-heal-worker.ts`, security/API/eval workers) | Yes, same image with a different command | Existing |
| AI orchestration (Autonomous QE, repair LLM calls, Copilot) | Inside the operator / self-heal workers and API | Same image; scales with the workers | Existing |
| Licensing and entitlement validation | Library inside the control plane and workers; operator CLI `scripts/license-admin.ts` | A separate licensing service is **Planned**; self-hosted installs verify offline today | Tested locally |
| Reporting and artifact storage | Filesystem roots (`TM_GENERATED_ROOT`, `TM_CURATED_ROOT`, `TM_REPORT_ROOT`, `TM_AUTH_SESSION_ROOT`, `TM_LIVE_SECURITY_ROOT`) served through the artifact policy | Mount as shared volumes. Object storage is **Planned**. | Existing |
| State | PostgreSQL 15+ and Redis 7 (BullMQ, rate limiting, cancel keys) | Managed services recommended | Existing |

Organization and project boundaries are enforced in the control plane and in every work admission. They are the same in every deployment mode, because workers only execute work the control plane admitted.

## Deployment modes

1. **Hosted (TestMind-operated).** Licenses are issued from the TestMind control plane; `TM_DEPLOYMENT_MODE=hosted`.
2. **Self-hosted / dedicated.**
   - `TM_DEPLOYMENT_MODE=self_hosted`, `TM_LICENSE_TOKEN=<tmlic1…>`, `TM_LICENSE_PUBLIC_KEYS='{"<kid>":"<PEM>"}'`, `TM_INSTALLATION_ID=<stable id>`.
   - Import the token once: `tsx src/scripts/license-admin.ts activate --token … --installation …`.
   - Optional online revalidation catches revocation. During an outage, new work continues for the license's `graceDays`. Reads and in-flight work are never interrupted.
3. **Embedded / OEM.** The partner's backend calls `/v1` with service-principal keys scoped to the projects of its own organization. OEM edition entitlements apply.

## Reference topology (self-hosted)

```
            [ ingress / TLS ] --> control plane x2 (stateless) --> PostgreSQL (primary + replica)
                                         |                    \-> Redis (BullMQ, rate limits)
                                         v
                       execution workers xN (isolated network segment, egress allowlist)
                                         |
                              shared artifact volume(s) (or object storage, Planned)
```

## Configuration and secrets

- Configuration comes from environment variables, validated at boot by `config/env.ts` and `config/validateProductionConfig.ts`.
- Keep secrets in the platform secret manager, never in images:
  - `DATABASE_URL`, Redis URL, Clerk keys, LLM provider keys;
  - `TM_API_KEY_PEPPER` (≥16 characters; rotating it invalidates every API key);
  - `TM_LICENSE_TOKEN`;
  - `TM_LICENSE_SIGNING_KEY` on the issuing control plane **only**.
- Project secrets are encrypted in the database (`lib/crypto.ts`) and are never readable through `/v1`.
- Licensing flags:
  - `TM_LICENSING_MODE` (`off` | `observe` | `enforce`; default `observe`);
  - `TM_PUBLIC_API_ENABLED` (default off);
  - `TM_PUBLIC_API_RATE_LIMIT`;
  - `TM_USAGE_RECONCILE_INTERVAL_MS` (opt-in).

## Database migrations

- Apply migrations with `prisma migrate deploy` only, which never resets data. Do **not** run `prisma migrate dev` against shared databases.
- Migrations are additive by policy (the platform migration adds tables and nullable columns only). Take a backup before every upgrade.

## Backup and recovery

- PostgreSQL: point-in-time recovery or nightly `pg_dump`.
- Artifact volumes: snapshot together with the database (generated/curated suites and run evidence).
- Redis holds no system of record. After a Redis loss, run `scripts/reconcile-usage.ts`: it republishes admitted-but-unpublished work from the outbox and reports orphans.
- Practise a restore every quarter.

## Monitoring and observability

- `GET /health`; structured Fastify logs; BullMQ queue depth and failed counts.
- Audit signals in `OrgAuditEvent`: `entitlement.blocked`, `entitlement.over_limit_observed`, `metering.attribution_anomaly`, `metering.orphan_source`, license lifecycle events.
- Alert on: reconciliation reporting orphans or pending outbox entries; license state `grace`/`unverified`; sustained 429s on `/v1`.

## Network restrictions

- Control plane: ingress 443 only.
- Workers: no ingress. Egress is restricted to the applications under test and the LLM provider. Target URLs are validated by `lib/safe-fetch.ts` (SSRF guard).
- Database and Redis on private subnets.

## Worker isolation

- Workers run untrusted test code and browsers. Run them in a separate node pool/namespace with no credentials beyond the database/Redis/LLM.
- Use the existing sandbox policies (`runner/node-test-exec.ts`, `runner/dev-agent-sandbox.ts`, `runner/python-sandbox`).
- Keep the approval gates and the security approval backstop (`approvalGranted`) enabled.

## Version upgrades

- Semantic versions for images.
- The `/v1` API is date-versioned (`TestMind-Api-Version`). Additive changes keep the version; breaking changes require a new version and a deprecation window (see the distribution plan).
- Roll the control plane first, then the workers. Queue payloads stay backward compatible within a minor version.

## License verification

- Offline Ed25519 verification against configured public keys, with optional installation binding. Key rotation adds a new `kid`.
- Revocation is immediate online; offline installs rely on expiry plus periodic revalidation.

## Data retention controls (Planned)

Per-organization retention for run evidence, traces and logs, and for idempotency records (24 hours today) and audit events, with export before deletion. Not implemented in this pass.
