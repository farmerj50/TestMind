"""TestMind integration API client (Python >= 3.9, standard library only).

Safety: the API key comes from the constructor or TESTMIND_API_KEY and is never logged or put in
errors. GETs retry transient failures; work-creating POSTs always send an Idempotency-Key that is
reused across retries, so a retry can never start duplicate work. 429 honours Retry-After.
"""
from __future__ import annotations

import json
import os
import random
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable, Dict, Iterable, Optional

from .errors import NetworkError, TestMindError, TimeoutError_, error_from_response

API_VERSION = "2026-12-01"
TERMINAL_STATUSES = ("succeeded", "failed", "canceled", "partial", "unverified")
# "blocked" lifecycle = finished, needs human action (autonomous QE). Older servers send no lifecycle.
TERMINAL_LIFECYCLES = ("completed", "blocked", "failed", "canceled")


def is_terminal(execution: dict) -> bool:
    lc = execution.get("lifecycle")
    return lc in TERMINAL_LIFECYCLES if lc else execution.get("status") in TERMINAL_STATUSES
_KEY_RE = re.compile(r"^tm_[a-z0-9]{16}_[A-Za-z0-9_-]{40,64}$")
__version__ = "0.1.0"


class _Secret:
    """Holds the API key; its repr/str are redacted so object dumps (vars(), loggers, debuggers) never show it."""
    __slots__ = ("_v",)

    def __init__(self, v: str):
        self._v = v

    def reveal(self) -> str:
        return self._v

    def __repr__(self) -> str:
        return "<redacted>"

    __str__ = __repr__


class TestMindClient:
    __test__ = False

    def __init__(self, api_key: Optional[str] = None, base_url: Optional[str] = None, *, max_retries: int = 3,
                 timeout: float = 30.0, sleep: Callable[[float], None] = time.sleep,
                 on_version_mismatch: Optional[Callable[[str, str], None]] = None):
        key = api_key if api_key is not None else os.environ.get("TESTMIND_API_KEY", "")
        if not _KEY_RE.match(key or ""):
            raise TestMindError("A TestMind API key (tm_<prefix>_<secret>) is required: pass api_key or set TESTMIND_API_KEY", code="missing_api_key")
        self._key = _Secret(key)
        self.base_url = (base_url or os.environ.get("TESTMIND_API_URL") or "http://localhost:8787/v1").rstrip("/")
        self.max_retries = max(0, max_retries)
        self.timeout = timeout
        self._sleep = sleep
        self._on_version_mismatch = on_version_mismatch
        self._warned = False
        self.server_api_version: Optional[str] = None

    def __repr__(self) -> str:  # never reveal the key
        return f"TestMindClient(base_url={self.base_url!r}, api_version={API_VERSION!r})"

    # ── transport ──────────────────────────────────────────────────────────
    def request(self, method: str, path: str, *, body: Any = None, query: Optional[Dict[str, Optional[str]]] = None,
                idempotency_key: Optional[str] = None, raw: bool = False) -> Any:
        url = self.base_url + path
        q = {k: v for k, v in (query or {}).items() if v is not None}
        if q:
            url += "?" + urllib.parse.urlencode(q)
        headers = {"Authorization": f"Bearer {self._key.reveal()}", "Accept": "*/*" if raw else "application/json",
                   "TestMind-Api-Version": API_VERSION, "User-Agent": f"testmind-sdk-python/{__version__}"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        retryable = method == "GET" or bool(idempotency_key)
        attempt = 0
        while True:
            req = urllib.request.Request(url, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    self._check_version(res.headers.get("testmind-api-version"))
                    payload = res.read().decode()
                    if raw:
                        return payload
                    return json.loads(payload) if payload else None
            except urllib.error.HTTPError as e:
                self._check_version(e.headers.get("testmind-api-version"))
                try:
                    parsed = json.loads(e.read().decode() or "null")
                except ValueError:
                    parsed = None
                err = error_from_response(e.code, parsed, {k.lower(): v for k, v in e.headers.items()})
                if err.retryable and retryable and attempt < self.max_retries:
                    self._sleep(min(60.0, getattr(err, "retry_after", 0) or _backoff(attempt)))
                    attempt += 1
                    continue
                raise err from None
            except (urllib.error.URLError, OSError) as e:
                if retryable and attempt < self.max_retries:
                    self._sleep(_backoff(attempt))
                    attempt += 1
                    continue
                raise NetworkError(f"Could not reach TestMind ({type(e).__name__})", code="network_error", retryable=True) from None

    def _check_version(self, server: Optional[str]) -> None:
        if not server:
            return
        self.server_api_version = server
        if server != API_VERSION and not self._warned:
            self._warned = True
            if self._on_version_mismatch:
                self._on_version_mismatch(server, API_VERSION)

    # ── resources ──────────────────────────────────────────────────────────
    def list_projects(self) -> list:
        return self.request("GET", "/projects")["projects"]

    def get_project(self, project_id: str) -> dict:
        return self.request("GET", f"/projects/{_q(project_id)}")

    def import_requirement(self, project_id: str, text: str) -> dict:
        return self.request("POST", f"/projects/{_q(project_id)}/requirements", body={"text": text})

    def start_execution(self, project_id: str, *, suite_id: Optional[str] = None, base_url: Optional[str] = None,
                        environment_id: Optional[str] = None, objective: Optional[str] = None,
                        idempotency_key: Optional[str] = None) -> dict:
        body = {k: v for k, v in {"suiteId": suite_id, "baseUrl": base_url, "environmentId": environment_id, "objective": objective}.items() if v is not None}
        return self.request("POST", f"/projects/{_q(project_id)}/executions", body=body, idempotency_key=idempotency_key or str(uuid.uuid4()))["execution"]

    def start_qe_run(self, project_id: str, input: str, *, input_kind: str = "app_url", base_url: Optional[str] = None,
                     environment_id: Optional[str] = None, plan_only: bool = False, idempotency_key: Optional[str] = None) -> dict:
        body = {k: v for k, v in {"inputKind": input_kind, "input": input, "baseUrl": base_url, "environmentId": environment_id}.items() if v is not None}
        path = "analyses" if plan_only else "qe-runs"
        return self.request("POST", f"/projects/{_q(project_id)}/{path}", body=body, idempotency_key=idempotency_key or str(uuid.uuid4()))["qeRun"]

    def get_execution(self, execution_id: str) -> dict:
        return self.request("GET", f"/executions/{_q(execution_id)}")["execution"]

    def cancel_execution(self, execution_id: str) -> dict:
        return self.request("POST", f"/executions/{_q(execution_id)}/cancel")

    def retry_execution(self, execution_id: str, *, idempotency_key: Optional[str] = None) -> dict:
        return self.request("POST", f"/executions/{_q(execution_id)}/retry", idempotency_key=idempotency_key or str(uuid.uuid4()))["execution"]

    def get_results(self, execution_id: str) -> dict:
        return self.request("GET", f"/executions/{_q(execution_id)}/results")

    def get_junit(self, execution_id: str) -> str:
        return self.request("GET", f"/executions/{_q(execution_id)}/results", query={"format": "junit"}, raw=True)

    def get_evidence(self, execution_id: str) -> dict:
        return self.request("GET", f"/executions/{_q(execution_id)}/evidence")

    def list_artifacts(self, execution_id: str) -> dict:
        """Allowlisted run evidence (screenshots, sanitized traces, videos, redacted logs). Needs scope artifacts:read."""
        return self.request("GET", f"/executions/{_q(execution_id)}/artifacts")

    def download_artifact(self, execution_id: str, artifact_id: str, *, max_bytes: int = 32 * 1024 * 1024) -> dict:
        """Downloads one artifact. Returns {"data": bytes, "content_type", "filename", "kind", "policy"}.

        The body is read in chunks and abandoned once it exceeds max_bytes (TestMindError code
        "artifact_too_large"), so a misbehaving server cannot exhaust memory.
        """
        url = self.base_url + f"/executions/{_q(execution_id)}/artifacts/{_q(artifact_id)}"
        headers = {"Authorization": f"Bearer {self._key.reveal()}", "Accept": "*/*",
                   "TestMind-Api-Version": API_VERSION, "User-Agent": f"testmind-sdk-python/{__version__}"}
        attempt = 0
        while True:
            req = urllib.request.Request(url, method="GET", headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    self._check_version(res.headers.get("testmind-api-version"))
                    if int(res.headers.get("content-length") or 0) > max_bytes:
                        raise TestMindError(f"Artifact exceeds max_bytes ({max_bytes})", code="artifact_too_large")
                    chunks, size = [], 0
                    while True:
                        chunk = res.read(65536)
                        if not chunk:
                            break
                        size += len(chunk)
                        if size > max_bytes:
                            raise TestMindError(f"Artifact exceeds max_bytes ({max_bytes})", code="artifact_too_large")
                        chunks.append(chunk)
                    m = re.search(r'filename="([^"]+)"', res.headers.get("content-disposition") or "")
                    return {"data": b"".join(chunks), "content_type": res.headers.get("content-type"),
                            "filename": m.group(1) if m else "artifact", "kind": res.headers.get("x-testmind-artifact-kind"),
                            "policy": res.headers.get("x-testmind-artifact-policy")}
            except urllib.error.HTTPError as e:
                self._check_version(e.headers.get("testmind-api-version"))
                try:
                    parsed = json.loads(e.read().decode() or "null")
                except ValueError:
                    parsed = None
                err = error_from_response(e.code, parsed, {k.lower(): v for k, v in e.headers.items()})
                if err.retryable and attempt < self.max_retries:
                    self._sleep(min(60.0, getattr(err, "retry_after", 0) or _backoff(attempt)))
                    attempt += 1
                    continue
                raise err from None
            except (urllib.error.URLError, OSError) as e:
                if attempt < self.max_retries:
                    self._sleep(_backoff(attempt))
                    attempt += 1
                    continue
                raise NetworkError(f"Could not reach TestMind ({type(e).__name__})", code="network_error", retryable=True) from None

    def get_events(self, execution_id: str, after: Optional[str] = None) -> dict:
        return self.request("GET", f"/executions/{_q(execution_id)}/events", query={"after": after})

    def request_repair(self, execution_id: str, test_result_id: str, *, idempotency_key: Optional[str] = None) -> dict:
        return self.request("POST", f"/executions/{_q(execution_id)}/repairs", body={"testResultId": test_result_id}, idempotency_key=idempotency_key or str(uuid.uuid4()))

    def create_webhook(self, url: str, events: Optional[Iterable[str]] = None) -> dict:
        """Returns {"webhook", "secret"}; the signing secret is shown ONCE."""
        body: Dict[str, Any] = {"url": url}
        if events is not None:
            body["events"] = list(events)
        return self.request("POST", "/webhooks", body=body)

    def list_webhooks(self) -> list:
        return self.request("GET", "/webhooks")["webhooks"]

    def delete_webhook(self, webhook_id: str) -> dict:
        return self.request("DELETE", f"/webhooks/{_q(webhook_id)}")

    def get_entitlements(self) -> dict:
        return self.request("GET", "/entitlements")

    def wait_for_completion(self, execution_id: str, *, timeout: float = 1800.0, interval: float = 5.0,
                            on_event: Optional[Callable[[dict], None]] = None) -> dict:
        deadline = time.monotonic() + timeout
        cursor = None
        while True:
            if on_event:
                try:
                    page = self.get_events(execution_id, cursor)
                    for ev in page.get("events", []):
                        on_event(ev)
                    cursor = page.get("cursor") or cursor
                except TestMindError:
                    pass
            ex = self.get_execution(execution_id)
            if is_terminal(ex):
                return ex
            if time.monotonic() >= deadline:
                raise TimeoutError_(f"Execution {execution_id} did not finish in time (last status: {ex['status']})", code="wait_timeout")
            self._sleep(min(interval, max(0.0, deadline - time.monotonic())))

    def wait_for_results(self, execution_id: str, **kw: Any) -> dict:
        self.wait_for_completion(execution_id, **kw)
        return self.get_results(execution_id)


def _q(s: str) -> str:
    return urllib.parse.quote(s, safe="")


def _backoff(attempt: int) -> float:
    return min(8.0, 0.25 * 2 ** attempt) + random.random() / 10
