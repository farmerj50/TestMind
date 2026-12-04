#!/usr/bin/env sh
# TestMind quality gate - generic wrapper for any CI system that can run a shell command.
# Requires: Node 20+, TESTMIND_API_KEY (from your CI secret store), TESTMIND_API_URL,
#           TESTMIND_PROJECT_ID. Optional: TESTMIND_SUITE_ID, TESTMIND_GATE, TESTMIND_TIMEOUT,
#           TESTMIND_REPORT_DIR, TESTMIND_CLI_PACKAGE, TESTMIND_IDEMPOTENCY_KEY.
# Exit code is the CLI's: 0 passed, 1 gate failed, 2 usage, 3 auth/entitlement, 4 timeout,
# 5 canceled, 6 infrastructure.
set -eu

: "${TESTMIND_API_KEY:?TESTMIND_API_KEY must come from the CI secret store}"
: "${TESTMIND_API_URL:?TESTMIND_API_URL is required}"
: "${TESTMIND_PROJECT_ID:?TESTMIND_PROJECT_ID is required}"
REPORT_DIR="${TESTMIND_REPORT_DIR:-reports}"

if ! command -v testmind >/dev/null 2>&1; then
  npm install -g "${TESTMIND_CLI_PACKAGE:-@testmind/sdk@0.1.0}" >/dev/null
fi

set -- run --project "$TESTMIND_PROJECT_ID" \
  --gate "${TESTMIND_GATE:-total>=1,failed<=0,errors<=0}" \
  --timeout "${TESTMIND_TIMEOUT:-40m}" \
  --junit "$REPORT_DIR/testmind-junit.xml" \
  --json "$REPORT_DIR/testmind-results.json" \
  --artifacts-dir "$REPORT_DIR/evidence"
[ -n "${TESTMIND_SUITE_ID:-}" ] && set -- "$@" --suite "$TESTMIND_SUITE_ID"
# Pass a stable key per pipeline attempt for CI systems the CLI does not auto-detect.
[ -n "${TESTMIND_IDEMPOTENCY_KEY:-}" ] && set -- "$@" --idempotency-key "$TESTMIND_IDEMPOTENCY_KEY"

set +e
testmind "$@"
code=$?
set -e
echo "testmind exited with $code"
exit "$code"
