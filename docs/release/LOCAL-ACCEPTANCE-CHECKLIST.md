# RC-2026-12-01: local acceptance checklist

Tick each item on your machine. Everything runs locally against your dev database. **Never** point a side-effecting check (form submits, XSS probes, registration) at bes-app.com.

**Setup**
- [ ] Dev API is running from `TestMind-current` with `START_WORKERS=1`; `GET http://127.0.0.1:8787/health` returns 200.
- [ ] Exactly one worker per queue: only one `tsx watch` for `TestMind-current`, and the `TestMind-main` watchers stopped.
- [ ] Web app signs in through Clerk.
- [ ] Only for the API section: in `apps/api/.env`, temporarily set `TM_PUBLIC_API_ENABLED=1` and `TM_API_KEY_PEPPER=<16+ random chars>`, then restart the API. **Remove both afterwards.**

## 1. Autonomous QE
- [ ] Automated, through the live worker: from `apps/api`, run `TM_E2E_REAL_WORKER=1 node --import tsx --test --test-force-exit src/public-api/v1/real-worker-qe.e2e.ts src/public-api/v1/real-worker.e2e.ts`. Expect 3/3 pass. The tests start and stop their own approved fixture and clean up their data.
- [ ] Manual: in the UI (QA agent → Run full autonomous flow), run QE against an **https staging app of your own**, not bes-app.com.
- [ ] Stages run in order: input → discovery → plan → generate → execute → repair → review. The final status is truthful (`succeeded`, `partial` or `unverified`, never a silent pass).
- [ ] The summary reads "Verified X/Y …", and any weak observations are listed separately (not counted as verified).
- [ ] Open the Bes project: the knowledge panel no longer shows `/agent*`, `/operator*`, `/qa-agent`, `/dashboard`, `/pricing`, `/privacy` or `/contact`. The 12 signed-in Bes routes still appear, **blocked pending credentials**.
- [ ] No Bes side-effect test runs without an approval prompt. Decline it, and the scenarios show "Required approval was not granted".

## 2. Suite execution
- [ ] Run a curated suite against an **https** staging URL: it completes, and the run page shows pass/fail counts, duration and the failure message for each failing test.
- [ ] Run a QA suite against `http://127.0.0.1:9999` or `http://169.254.169.254`. It is refused with "Target URL rejected…", and no browser starts.
- [ ] The run folder `testmind-reports/runner-logs/<runId>/egress.json` exists, with `"policy": "test_target"`.
- [ ] Cancel a running suite: the status becomes `canceled` and the worker stops the run.

## 3. API integration (public API enabled locally only)
- [ ] Create a service principal and key (`/orgs/<slug>/service-principals`). The key is shown once.
- [ ] `node --import tsx packages/sdk/src/cli.ts run --project <id> --suite <id> --gate "passRate>=80" --json out.json --artifacts-dir ev` with `TESTMIND_API_KEY` set:
  - exit 0 or 1 matches the gate;
  - `out.json` shows `lifecycle` and `outcome` with real counts;
  - `ev/artifacts/` contains screenshots and logs.
- [ ] A key from another org, a revoked key, or a project that isn't granted gives exit 3, and the CLI never prints the key.
- [ ] Python: `python -c "import testmind; print(testmind.TestMindClient().list_projects())"` (run from `sdks/python`) lists only granted projects.
- [ ] Afterwards, remove `TM_PUBLIC_API_ENABLED` and `TM_API_KEY_PEPPER`, restart, and confirm `GET /v1/projects` returns 404.

## 4. Reporting
- [ ] The run page and Allure report load for a recent run.
- [ ] JUnit (`results?format=junit` or the CLI `--junit`) counts each test once, even after QE repair re-runs.
- [ ] The Copilot answer about a run cites run evidence and shows no secrets.

## 5. Artifacts
- [ ] Screenshot download works.
- [ ] Logs are redacted (a project secret value never appears).
- [ ] A trace is served only as `sanitized-*.zip`; an unsanitizable trace returns 422.
- [ ] Another user's run artifact returns 404, as do `.auth` and `report.json` through `/v1`.

## 6. Authentication
- [ ] UI routes require Clerk sign-in, and an API key does not work on UI routes.
- [ ] An invited user accepts an org invite (`POST /orgs/invites/accept`), and the seat count updates.

## 7. Project isolation
- [ ] User A cannot see user B's runs, jobs, artifacts or QE runs (404, not 403).
- [ ] An org service principal sees only granted org projects. User-owned projects never appear.
- [ ] Bes knowledge contains only Bes routes, and a new Bes QE run does not re-add `/agent/pages` (seeds ignore generated-test claims).

**Sign-off:** _________ (date) - record any failure with the run ID and the screenshot or log path.
