# TestMind CI/CD reference templates

Audience: engineers wiring TestMind into a pipeline. These are **reference templates to copy**: TestMind never edits your pipelines or repositories.

| File | System |
|---|---|
| `github-actions.yml` | GitHub Actions |
| `gitlab-ci.yml` | GitLab CI |
| `Jenkinsfile` | Jenkins (declarative) |
| `azure-pipelines.yml` | Azure DevOps |
| `testmind-gate.sh` | Any CI that can run a shell command |

All of them call the `testmind` CLI (`packages/sdk`). **The CLI is not published yet**: set `TESTMIND_CLI_PACKAGE` to your internal registry name or a tarball built with `npm pack` in `packages/sdk`.

## Setup

1. An org owner/admin creates a service principal with scopes `projects:read executions:write executions:read`, grants it `execute` on the project, and issues a key (`/orgs/:slug/service-principals`).
2. Store the key as a masked secret named `TESTMIND_API_KEY`. It is read only from the environment and never echoed. The CLI refuses `--api-key` on the command line.
3. Set `TESTMIND_API_URL` (e.g. `https://testmind.example.com/v1`), `TESTMIND_PROJECT_ID` and, optionally, `TESTMIND_SUITE_ID`.

## Behaviour

- **Headless:** the execution runs on TestMind workers; the CI job only polls.
- **Quality gate:** `--gate "passRate>=95,failed<=0,total>=1"`.
  - Metrics: `total`, `passed`, `failed`, `errors`, `skipped`, `passRate`.
  - Default gate: `total>=1,failed<=0,errors<=0`.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | Gate passed |
  | 1 | Gate failed |
  | 2 | Usage or configuration error |
  | 3 | Authentication, scope, entitlement, or project not visible |
  | 4 | Timeout (the execution is canceled) |
  | 5 | Execution canceled |
  | 6 | Infrastructure or server error |

- **Reports:** JUnit (`--junit`), machine-readable JSON (`--json`) with the gate evaluation, and evidence references (`--artifacts-dir`).
- **Retries:** the CLI derives an idempotency key from the CI build identity:
  - GitHub: `GITHUB_RUN_ID`/`GITHUB_RUN_ATTEMPT`
  - GitLab: `CI_PIPELINE_ID`/`CI_JOB_ID`
  - Jenkins: `BUILD_TAG`
  - Azure: `BUILD_BUILDID`/`SYSTEM_JOBATTEMPT`

  Re-running the same attempt re-attaches to the same execution instead of starting a new one.
- **Cancellation and timeouts:** SIGINT/SIGTERM from the CI system (pipeline cancel, job timeout) and `--timeout` both cancel the remote execution.
- **Environment selection:** `--env <environmentId>`, or `--base-url <url>` (validated server-side).
- **Autonomous QE:** `testmind run --project <id> --qe https://app.example.com --gate ...` starts an autonomous QE run instead of a suite execution.
