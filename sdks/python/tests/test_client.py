"""Python SDK tests against a REAL local HTTP server (http.server in a thread)."""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

import testmind
from testmind import (AuthenticationError, ConflictError, EntitlementError, NetworkError, NotFoundError, PermissionError_,
                      RateLimitError, ServerError, TestMindClient, TimeoutError_, ValidationError, evaluate_gates, parse_gates)

KEY = "tm_0123456789abcdef_" + "p" * 48
SCRIPT = []   # list of (status, body, headers) responses, consumed in order
CALLS = []    # (method, path, headers, body)


class Handler(BaseHTTPRequestHandler):
    def _serve(self):
        n = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(n) or b"null") if n else None
        CALLS.append((self.command, self.path, {k.lower(): v for k, v in self.headers.items()}, body))
        status, payload, headers = SCRIPT.pop(0) if SCRIPT else (500, {"error": {"code": "internal_error", "message": "x", "requestId": "r"}}, {})
        data = payload.encode() if isinstance(payload, str) else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("testmind-api-version", headers.pop("testmind-api-version", testmind.API_VERSION))
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = _serve

    def log_message(self, *a):
        pass


def err(code):
    return {"error": {"code": code, "message": "nope", "requestId": "req-7"}}


class ClientTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.srv.server_port}/v1"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        SCRIPT.clear()
        CALLS.clear()
        self.slept = []
        self.c = TestMindClient(KEY, self.url, sleep=self.slept.append)

    def test_requires_key_and_never_reveals_it(self):
        with self.assertRaises(testmind.TestMindError):
            TestMindClient("bad", self.url)
        self.assertNotIn(KEY, repr(self.c))
        self.assertNotIn(KEY, str(vars(self.c)))

    def test_typed_errors(self):
        cases = [(401, "unauthorized", AuthenticationError), (403, "insufficient_scope", PermissionError_), (403, "entitlement_limit", EntitlementError),
                 (404, "not_found", NotFoundError), (400, "invalid_request", ValidationError), (422, "idempotency_key_reused", ValidationError), (409, "invalid_state", ConflictError)]
        for status, code, cls in cases:
            SCRIPT.append((status, err(code), {}))
            with self.assertRaises(cls) as cm:
                self.c.list_projects()
            self.assertEqual((cm.exception.code, cm.exception.request_id), (code, "req-7"))
            self.assertNotIn(KEY, str(cm.exception))

    def test_get_retries_transient_failures_honouring_retry_after(self):
        SCRIPT.extend([(503, err("internal_error"), {}), (429, err("rate_limited"), {"retry-after": "4"}), (200, {"projects": [{"id": "p1"}]}, {})])
        self.assertEqual(self.c.list_projects(), [{"id": "p1"}])
        self.assertEqual(len(CALLS), 3)
        self.assertEqual(self.slept[1], 4.0)
        self.assertEqual(CALLS[0][2]["authorization"], f"Bearer {KEY}")
        self.assertEqual(CALLS[0][2]["testmind-api-version"], testmind.API_VERSION)

    def test_post_retries_reuse_one_idempotency_key_and_cancel_is_not_retried(self):
        SCRIPT.extend([(502, err("internal_error"), {}), (202, {"execution": {"id": "e1", "status": "queued"}}, {})])
        self.assertEqual(self.c.start_execution("p1", suite_id="s1")["id"], "e1")
        self.assertEqual(CALLS[0][2]["idempotency-key"], CALLS[1][2]["idempotency-key"])
        self.assertEqual(CALLS[0][3], {"suiteId": "s1"})
        SCRIPT.append((503, err("internal_error"), {}))
        with self.assertRaises(ServerError):
            self.c.cancel_execution("e1")
        self.assertEqual(len(CALLS), 3)

    def test_exhausted_retries_and_network_errors(self):
        SCRIPT.extend([(500, err("internal_error"), {})] * 4)
        with self.assertRaises(ServerError):
            self.c.list_projects()
        down = TestMindClient(KEY, "http://127.0.0.1:9/v1", sleep=lambda s: None, max_retries=1, timeout=2)
        with self.assertRaises(NetworkError):
            down.list_projects()
        SCRIPT.append((429, err("rate_limited"), {"retry-after": "2"}))
        with self.assertRaises(RateLimitError) as cm:
            TestMindClient(KEY, self.url, max_retries=0).list_projects()
        self.assertEqual(cm.exception.retry_after, 2.0)

    def test_wait_for_results_streams_events_and_times_out(self):
        SCRIPT.extend([(200, {"events": [{"at": "t1", "type": "execution.started"}], "cursor": "t1"}, {}), (200, {"execution": {"id": "e", "status": "running"}}, {}),
                       (200, {"events": [], "cursor": "t1"}, {}), (200, {"execution": {"id": "e", "status": "succeeded"}}, {}),
                       (200, {"results": [{"status": "passed"}], "runs": []}, {})])
        seen = []
        res = self.c.wait_for_results("e", on_event=lambda e: seen.append(e["type"]))
        self.assertEqual(res["results"][0]["status"], "passed")
        self.assertEqual(seen, ["execution.started"])
        self.assertIn("after=t1", CALLS[2][1])
        SCRIPT.extend([(200, {"execution": {"id": "e", "status": "running"}}, {})] * 3)
        with self.assertRaises(TimeoutError_):
            self.c.wait_for_completion("e", timeout=0)

    def test_version_mismatch_reported_once_and_junit_raw(self):
        seen = []
        c = TestMindClient(KEY, self.url, on_version_mismatch=lambda s, cl: seen.append(s))
        SCRIPT.extend([(200, {"projects": []}, {"testmind-api-version": "2027-01-01"}), (200, "<testsuites/>", {"testmind-api-version": "2027-01-01"})])
        c.list_projects()
        self.assertEqual(c.get_junit("e1"), "<testsuites/>")
        self.assertEqual(seen, ["2027-01-01"])

    def test_gates_match_typescript_semantics(self):
        r = {"results": [{"status": "passed"}] * 3 + [{"status": "failed"}, {"status": "skipped"}]}
        rep = evaluate_gates(r, parse_gates("passRate>=75,failed<=1,total>=5"))
        self.assertTrue(rep["passed"])
        self.assertEqual(rep["metrics"]["passRate"], 75.0)
        self.assertFalse(evaluate_gates(r, parse_gates(testmind.DEFAULT_GATES))["passed"])
        self.assertFalse(evaluate_gates({"results": []}, parse_gates(testmind.DEFAULT_GATES))["passed"])
        with self.assertRaises(ValueError):
            parse_gates("coverage>=1")


if __name__ == "__main__":
    unittest.main()
