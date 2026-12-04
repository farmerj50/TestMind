import unittest

from testmind import InMemoryDedupe, verify_webhook

# Shared cross-language vector (server signing.ts, TS SDK and this SDK must agree).
SECRET = "whsec_test_vector_secret"
ID = "evt_execution.succeeded_job1"
TS = 1764547200
BODY = '{"id":"evt_execution.succeeded_job1","type":"execution.succeeded"}'
SIG = "v1=eb4cefbad5a6ae06389775a099989e112ba4183eb9a6a071ac2260eaa8e78da8"


def headers(**o):
    h = {"TestMind-Webhook-Id": ID, "TestMind-Webhook-Timestamp": str(TS), "TestMind-Webhook-Signature": SIG}
    h.update(o)
    return h


class WebhookTests(unittest.TestCase):
    def test_vector_and_bytes_body(self):
        r = verify_webhook(SECRET, headers(), BODY.encode(), now=TS)
        self.assertTrue(r["ok"])
        self.assertEqual(r["event"]["type"], "execution.succeeded")

    def test_rejections(self):
        self.assertEqual(verify_webhook(SECRET, headers(), BODY.replace("succeeded\"}", "failed\"}"), now=TS)["reason"], "bad_signature")
        self.assertEqual(verify_webhook("whsec_other", headers(), BODY, now=TS)["reason"], "bad_signature")
        self.assertEqual(verify_webhook(SECRET, {"TestMind-Webhook-Id": ID}, BODY, now=TS)["reason"], "missing_headers")
        self.assertEqual(verify_webhook(SECRET, headers(), BODY, now=TS + 301)["reason"], "stale_timestamp")

    def test_replay_and_forgery_do_not_poison_dedupe(self):
        store = InMemoryDedupe()
        self.assertFalse(verify_webhook(SECRET, headers(), "tampered", now=TS, dedupe=store)["ok"])
        self.assertTrue(verify_webhook(SECRET, headers(), BODY, now=TS, dedupe=store)["ok"])
        self.assertEqual(verify_webhook(SECRET, headers(), BODY, now=TS, dedupe=store)["reason"], "replayed")


if __name__ == "__main__":
    unittest.main()
