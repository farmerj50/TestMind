# testmind (Python SDK)

Python client for the TestMind integration API (`/v1`, API version `2026-12-01`). Python 3.9+, **standard library only**. Not published: install from this directory (`pip install ./sdks/python`).

```python
import testmind

client = testmind.TestMindClient()  # reads TESTMIND_API_KEY and TESTMIND_API_URL
run = client.start_execution("project-id", suite_id="suite-id")
results = client.wait_for_results(run["id"], timeout=1800)

gate = testmind.evaluate_gates(results, testmind.parse_gates("passRate>=95,failed<=0"))
raise SystemExit(0 if gate["passed"] else 1)
```

## Autonomous QE

```python
qe = client.start_qe_run("project-id", "https://app.example.com")
client.wait_for_completion(qe["id"], on_event=lambda e: print(e["type"]))
print(client.get_junit(qe["id"]))
```

## Lifecycle vs test outcome

`get_execution()` and `get_results()["execution"]` include:

- `lifecycle`: whether the execution finished.
- `outcome`: what the tests did, with `result` (`passed`, `failed`, `no_tests`, `not_run`, `error`, `pending`), real counts, and `infrastructureError`.

A completed execution with failing tests is `lifecycle == "completed"` with `outcome["result"] == "failed"`.

## Run evidence

Requires the `artifacts:read` scope.

```python
lst = client.list_artifacts(execution_id)
shot = next(a for a in lst["artifacts"] if a["kind"] == "screenshot")
f = client.download_artifact(execution_id, shot["id"], max_bytes=lst["limits"]["screenshot"])
open(f["filename"], "wb").write(f["data"])
```

Logs are redacted and traces are served sanitized only. Downloads are bounded by the server's per-kind limits and by the client's `max_bytes`.

## Errors

Every API failure raises a subclass of `testmind.TestMindError` with `status`, `code` and `request_id`:

| Error class | When |
|---|---|
| `AuthenticationError` | 401 |
| `PermissionError_` | 403, missing scope |
| `EntitlementError` | 403, license, quota or feature |
| `NotFoundError` | 404, missing or not visible |
| `ValidationError` | 400 / 422 |
| `ConflictError` | 409 |
| `RateLimitError` | 429, with `retry_after` |
| `ServerError` | 5xx |
| `NetworkError` | transport failure |
| `TimeoutError_` | client-side wait exceeded |

## Retries and idempotency

GETs retry transient failures. Work-creating calls always send an `Idempotency-Key`, reused across retries; pass `idempotency_key=` to make retries across process restarts safe too. The API key is held in a redacted wrapper, so it never appears in `repr()`, `vars()` or error messages.

## Webhooks

```python
from testmind import verify_webhook, InMemoryDedupe

dedupe = InMemoryDedupe()  # use a shared store across receiver instances
result = verify_webhook(secret, request.headers, request.get_data(), dedupe=dedupe)
if not result["ok"]:
    abort(400)  # bad_signature | stale_timestamp | replayed | missing_headers
```

## Tests

```
python -m unittest discover -s tests
```
