# TestMind distribution and packaging plan

Audience: TestMind leadership, product, legal and engineering. Status labels follow `docs/architecture/PLATFORM.md`. **Nothing here has been published, sold or activated.** Billing is not enabled.

> A technical licensing mechanism (signed license tokens, entitlement checks) enforces what a customer has *been granted*. It does **not** by itself establish TestMind's legal ownership of the software, the right to redistribute third-party components, or the terms of any customer agreement. Those require counsel-reviewed contracts (EULA/MSA, OEM agreement, DPA) and a review of third-party obligations (`THIRD_PARTY_LICENSES.md`).

## Offerings

| Offering | What the customer gets | Technical basis | Status |
|---|---|---|---|
| Hosted subscription (Developer / Team / Enterprise) | Multi-tenant TestMind; org-scoped licenses with seats and usage limits | `License` + editions + metering + seats | Licensing **Tested locally**; billing integration **Planned** |
| Integration API access | `/v1` for service principals in licensed orgs | Service principals, API keys, scoped resolver | **Tested locally**, disabled by default |
| SDKs (TypeScript, Python) and CLI | Client libraries and `testmind run` with quality gates | OpenAPI contract `apps/api/openapi/v1.json` | **Planned** (next pass) |
| CI/CD templates | GitHub Actions, GitLab CI, Jenkins, Azure DevOps, generic shell | CLI | **Planned** (next pass) |
| Enterprise self-hosted package | Container images, deployment guide, offline license | `docs/enterprise/DEPLOYMENT.md`, offline token verification | Design; packaging **Planned** |
| OEM / embedded | Partner embeds TestMind through `/v1` under the OEM edition | `oem` edition, `oem_embedding` feature | Entitlement **Tested locally**; agreement and packaging **Planned** |

## Licensing model

- Editions and default limits are defined in `apps/api/src/lib/licensing/editions.ts`; per-license overrides are allowed.
- Existing customers without a license keep their current `PlanTier` behaviour. Machine API access requires a license.
- Enforcement rollout:
  1. `observe` (the default): meter and audit;
  2. review the over-limit audit events with customers;
  3. switch to `enforce` per environment, only with explicit approval.

## Versioning and release management

- **Server and images:** semantic versioning. Database migrations are additive and applied with `prisma migrate deploy`.
- **API:** date versions (`2026-12-01`).
  - Within a version: additive fields and new endpoints only.
  - Breaking changes ship as a new version, with at least 12 months' support for the previous one.
- **SDKs:** semantic versioning, each declaring the API version it targets.
- **Release gates:** the API regression suite, the security tests in this repository, OpenAPI parity, and a third-party license review for new dependencies.

## License administration

- TestMind operators: `scripts/license-admin.ts` (issue / renew / suspend / reactivate / revoke / list / activate).
  - The signing key lives only in the issuing environment's secret manager.
  - Every action is audited in `OrgAuditEvent`.
- Customer org owners/admins: `/orgs/:slug/license` (view), `/orgs/:slug/service-principals` (principals, grants, keys), `/orgs/:slug/audit`.
- **Future billing integration:** map provider events (subscription created / renewed / cancelled / past due) to `issueLicense`, `renewLicense` and `setLicenseStatus` behind a `BillingProvider` interface. Stripe is already a dependency; its webhook integration for licenses is **Planned**.

## Customer onboarding (target flow)

1. Create the organization and attach projects. User-owned projects are never machine-reachable.
2. TestMind issues a license (hosted) or a self-hosted token.
3. The org admin creates a service principal with minimal scopes, grants it per-project permissions, and issues a key (shown once).
4. The customer runs a smoke call (`GET /v1/entitlements`), then starts executions from CI.

## Upgrade compatibility

- Additive migrations; queue payloads backward compatible within a minor version; the outbox and reconciliation recover admitted work across restarts.
- Self-hosted upgrades: back up, `migrate deploy`, roll the control plane, then the workers.

## Support and maintenance boundaries

- **Supported:** TestMind server, workers, SDKs/CLI, documented APIs, the deployment reference.
- **Customer responsibility:** applications under test, their CI infrastructure, the network and secret management in self-hosted installs, the content of their tests.
- **Not covered:** modifications to TestMind code, unsupported deployment topologies, and third-party components beyond pass-through obligations.

## Third-party obligations

See `THIRD_PARTY_LICENSES.md`: 592 production npm packages, all permissive or attribution-only in this scan. Before any distribution, the inventory must be extended to container OS packages, browser binaries, external scanner tools and Python dependencies, and legal must approve NOTICE and attribution handling.
