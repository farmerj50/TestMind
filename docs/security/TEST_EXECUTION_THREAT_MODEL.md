# Test execution threat model

Status: current-state threat model  
Reviewed: 2026-12-03  
Security finding: F-01 is **confirmed, OPEN, and not remediated**

This document describes the current production architecture in source without changing it. The local isolated-executor prototype and Railway/Modal/broker integration work are intentionally out of scope and paused. Documentation alone does not provide process isolation.

## 1. Security objective

Test code may interact with its explicitly authorized target and approved test inputs, but must not be able to:

- read platform service secrets or unrelated project credentials;
- read or modify unrelated host/project files;
- connect to unauthorized internal, metadata, loopback, or external destinations;
- escape timeout/resource controls through child processes or browsers;
- cause one project's source, credentials, results, or artifacts to be attributed to another project; or
- publish a repair or behavior change without the required approval and verification.

The current Node execution path does not meet the first four objectives for untrusted code.

## 2. System and trust boundaries

```text
Human Clerk session             Machine API key (normally disabled)
        |                                  |
        v                                  v
API route + owner check          scope + org + project grant + license
        |                                  |
        +----------- PostgreSQL records ---+
                            |
          direct in-process | or BullMQ admission/job
                            v
                 API/worker host process
                 - project checkout/generated/curated files
                 - decrypted execution credentials
                 - platform process environment
                            |
                    runTests / Node child
                 config -> hooks -> specs -> subprocesses
                            |
                browser proxy (browser traffic only)
                            |
                  authorized target / network
```

The decisive trust boundary is the API/worker host to test-code transition. Today it is a normal child-process transition, not a sandbox boundary. Playwright's browser proxy is a narrower browser-network control and does not govern direct Node HTTP/fetch/raw sockets, configuration imports, dependencies, or child processes.

## 3. Assets

- Platform service credentials and encryption/signing material.
- Database, Redis, internal service, deployment, and cloud reachability available to the API/worker host.
- Saved project execution credentials, session state, repository credentials, and temporary run credentials.
- Source repositories, generated and curated suites, configuration, hooks, artifacts, reports, and historical results.
- Tenant/project authorization boundaries and actor attribution.
- Worker availability, execution capacity, licensing/metering integrity, and evidence integrity.

## 4. Threat actors and preconditions

| Actor | Relevant capability | Notes |
|---|---|---|
| Malicious authenticated project owner | Can create a project-owned curated suite, write source, and request execution. | This is the clearest reachable F-01 path. |
| Attacker with a stolen human session | Inherits the owner's route permissions. | Clerk compromise itself was not assessed. |
| Prompt-injected or compromised generator/dependency/repository | May place hostile behavior in generated source, imported config/hooks, or dependencies. | Whether current models can be induced to do this was not tested. Runtime containment must not depend on generation quality. |
| Compromised machine principal | Can use its scopes/project grants when `/v1` is enabled. | No arbitrary source upload was found in `/v1`; existing suite execution can still reach the runner. |
| Privileged queue/internal-service attacker | May alter queue payloads or invoke trusted internal paths. | Redis is assumed non-public; infrastructure access was not verified. |
| Accidental trusted developer/test | May unintentionally print, send, overwrite, or consume host resources. | F-01 also increases accidental-impact radius. |

## 5. Confirmed vulnerabilities

### V-01 — F-01: Node execution is not isolated

`runTests` starts Playwright, Vitest, or Jest as an ordinary host subprocess and constructs its environment with the complete parent `process.env` plus run inputs. Configuration imports, hooks, specs, package code, direct Node network APIs, raw sockets, spawned subprocesses, and browsers therefore share host-accessible permissions. The browser egress proxy does not cover those Node/process paths.

The recorded synthetic reproduction invoked the actual runner, inherited a synthetic canary, sent it to a loopback-only HTTP sink using Node code, and bypassed the browser proxy entirely. It used no real secret and does not establish production exploitation.

### V-02 — Reachable authenticated arbitrary-source admission

An authenticated project owner can write arbitrary content to an owned curated suite and select it for `/runner/run`. Path containment protects the write location, not the behavior of the source when executed. This makes V-01 reachable through a customer-authorized human workflow; it is not only a hypothetical property of an internal subprocess API.

### V-03 — Incomplete project/path binding in the direct-run route

The direct route authorizes the requested `Project`, but a supplied `suiteId` is looked up independently. Absolute selected paths are accepted when they exist, and a missing file can trigger a search across the global curated root. These are confirmed implementation defects in admission/binding. No production or cross-account exploitation was performed, so data disclosure and practical identifier discovery remain unverified.

## 6. Existing mitigating controls

- Clerk authentication and project-owner checks protect normal human routes.
- Curated suite writes require database-established ownership and use path-containment checks.
- Run/result/artifact reads resolve through the run's project owner.
- Service principals use hashed bearer keys, expiry/revocation/disable checks, scopes, organization membership, explicit project grants, licensed feature checks, rate limits, and audit events. The machine API is not registered by default.
- Target validation and the Playwright browser proxy constrain the browser paths they cover.
- Saved project secrets are encrypted at rest by application code; list routes omit values.
- Autonomous QE generally passes selected credential references rather than every project secret.
- Execution has application-level timeouts and cancellation behavior.
- Repair workflows have shared safety validation, approval, staged verification, authorization recheck, and guarded publication.
- Output/evidence redaction reduces accidental persisted-secret disclosure.

These controls reduce entry opportunities and evidence leakage. None is a process isolation boundary, and none closes V-01.

## 7. Realistic attack scenarios

The assessment uses qualitative likelihood only:

- **High:** ordinary product use directly provides the required capability with few special conditions.
- **Medium:** the path is credible but requires malicious intent, account compromise, a non-default feature, or specific knowledge.
- **Low:** multiple uncommon conditions or privileged/internal access are required.
- **Unverified:** source evidence is insufficient to rate reachability.

Impact is **Critical**, **High**, **Moderate**, or **Low**, based on the maximum credible confidentiality, integrity, availability, and tenant effect. These are not numeric probabilities.

| ID | Scenario | Likelihood | Impact | Justification |
|---|---|---:|---:|---|
| S-01 | A malicious or session-compromised project owner writes a spec that reads inherited platform environment entries and exfiltrates them through a worker-reachable connection. | Medium | Critical | Arbitrary owner-authored source and host execution are present. Authentication and project ownership are required; reachable destinations and actual production environment contents are unverified. Compromise of platform credentials could affect multiple tenants/services. |
| S-02 | Host-executed source probes internal services, metadata endpoints, loopback services, or raw sockets outside the authorized test target. | Medium | High | The synthetic Node HTTP bypass is proven and raw process networking is not confined. The production network topology and destination reachability were not inspected. |
| S-03 | Source reads unrelated project files, checked-out repositories, reports, or runtime files available to the execution account. | Medium | High | The child is a normal host process and absolute path selection exists. Exact production mounts/permissions and successful cross-project reads were not tested. |
| S-04 | A prompt-injected generated test, imported config/hook, or compromised dependency performs S-01 through S-03 without the user's intent. | Low | Critical | The runtime would permit it, but a successful generation/dependency supply-chain path was not reproduced. Consequences could equal S-01. |
| S-05 | A caller uses an unbound suite ID, absolute selected path, or global curated fallback to run another project's source under their own project. | Low | High | Code-level binding gaps are present. Opaque IDs and owner-scoped listings reduce discovery. No authenticated cross-account fixture test was run. |
| S-06 | Host code spawns descendants or consumes CPU/memory/disk beyond intended per-run controls, disrupting workers. | Medium | High | Application timeout/cancellation exists, but no OS/container resource boundary encloses all descendants. Practical production limits were not load-tested. |
| S-07 | A project secret injected for legitimate testing is read and transmitted by the test. | High | High | Direct `/runner/run` deliberately injects all project secrets. This is expected for trusted code but unsafe for hostile code; no isolation prevents misuse. |
| S-08 | Queue payload corruption causes project/credential context disagreement with the database-owned run. | Low | High | Requires internal queue/publisher compromise or defect; Redis is assumed private. Universal payload-to-run binding was not found. |
| S-09 | Logs or persisted evidence expose a secret after execution. | Low | Moderate | Redaction and no-env spawn logging are meaningful mitigations. Redaction completeness is never an execution boundary, but F-04-focused tests reduce this specific likelihood. |

## 8. Risk register

| Risk | Classification | Current treatment | Residual risk / evidence gap |
|---|---|---|---|
| R-01 Platform credential disclosure from Node test code | Confirmed vulnerability; realistic scenario | Authentication, owner checks, trusted-use expectation, no-env logging | Critical residual risk for untrusted/generated execution; production env categories and reachable egress are not runtime-verified. |
| R-02 Unauthorized process-level network access | Confirmed vulnerability; realistic scenario | Target checks and browser proxy for covered browser traffic | Direct Node/fetch/socket/subprocess traffic remains unconfined. |
| R-03 Cross-project source/file selection | Confirmed code-level admission gaps; exploit unverified | Opaque IDs, owner-scoped listing, normal project predicates | Needs authenticated synthetic cross-project verification and eventual boundary enforcement. |
| R-04 Arbitrary authenticated code execution | Confirmed reachable capability | Requires authenticated project ownership | This is incompatible with treating customer code as untrusted while using the host runner. |
| R-05 Generated/prompt-injected code abuse | Realistic but unverified scenario | Structured generation, safety checks, approval for repair publication | Model/dependency content cannot substitute for runtime containment. |
| R-06 Saved project credential misuse | Confirmed exposure within intended test process | Encryption at rest, owner-only management, selective refs in QE | Direct run injects all project secrets; hostile code can read them. |
| R-07 Resource exhaustion / descendant cleanup | Unverified operational risk | Timeouts, aborts, Windows process-tree termination logic | No hard per-run CPU/memory/PID/disk boundary was verified. |
| R-08 Incomplete forensic attribution | Confirmed traceability gap | Relational run/project/outcome records and workflow evidence | Direct actor, exact source digest, exposed credential categories, and durable queue history are incomplete. |
| R-09 Repair verification executing hostile source | Confirmed shared boundary with F-01 | Approval, static safety, staging, exact-case verification, guarded publication | Verification still executes Node code without hostile-code isolation. Repair safety is not an F-01 mitigation. |

## 9. Unverified assumptions

- Production API and workers do not contain unexpected platform secrets in their environments.
- Production network policy independently limits the destinations reachable by the worker account.
- Redis and internal queue publishers are not customer-accessible.
- Deployment filesystems/mounts prevent reads outside the intended working set.
- The public machine API remains disabled unless deliberately enabled with the documented gate.
- Only trusted internal tests currently use the arbitrary-source path in production.
- Clerk configuration, session security, organization membership, and production logging/retention match source intent.
- Source, database, and artifact backups preserve a coherent forensic history.

These assumptions must not be treated as verified controls.

## 10. Scope determination for the original F-01 reproduction

The original fixture proved a real subprocess-permission weakness, not a complete customer exploit chain. Current source tracing supplies the missing reachability evidence: an authenticated project owner can place arbitrary source in an owned suite and request its execution by the same runner. Therefore:

- F-01 represents a **reachable authenticated customer attack path** when that human execution route is available to customers.
- It does **not** prove unauthenticated access, authorization bypass, actual secret presence, successful production egress, cross-tenant compromise, or a historical breach.
- The cross-project selector gaps increase concern but require a separate synthetic authenticated runtime test before claiming exploitability.

## 11. Residual-risk statement

The existing runner remains appropriate only for code explicitly treated as trusted under a documented operating policy. Environment filtering, source scanning, output redaction, target validation, and browser proxies are useful defense in depth but are not sufficient security boundaries for untrusted Node code.

F-01 has not been remediated. This threat model changes no runtime behavior and provides no process, filesystem, network, resource, or secret isolation.

