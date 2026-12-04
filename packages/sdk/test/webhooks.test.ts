import test from "node:test";
import assert from "node:assert/strict";
import { verifyWebhook, InMemoryDedupe } from "../src/index.js";

// Shared cross-language vector (server signing.ts, this SDK and the Python SDK must all agree).
const SECRET = "whsec_test_vector_secret";
const ID = "evt_execution.succeeded_job1";
const TS = 1764547200;
const BODY = '{"id":"evt_execution.succeeded_job1","type":"execution.succeeded"}';
const SIG = "v1=eb4cefbad5a6ae06389775a099989e112ba4183eb9a6a071ac2260eaa8e78da8";
const headers = (o: Record<string, string> = {}) => ({ "testmind-webhook-id": ID, "testmind-webhook-timestamp": String(TS), "testmind-webhook-signature": SIG, ...o });

test("verifies the shared vector (header names case-insensitive, Headers object supported)", () => {
  const r = verifyWebhook({ secret: SECRET, headers: headers(), body: BODY, now: TS });
  assert.equal(r.ok, true);
  assert.equal((r as any).event.type, "execution.succeeded");
  assert.equal(verifyWebhook({ secret: SECRET, headers: new Headers(headers()), body: BODY, now: TS }).ok, true);
  assert.equal(verifyWebhook({ secret: SECRET, headers: { "TestMind-Webhook-Id": ID, "TestMind-Webhook-Timestamp": String(TS), "TestMind-Webhook-Signature": SIG }, body: BODY, now: TS }).ok, true);
});

test("rejects tampering, wrong secret, missing headers and stale timestamps", () => {
  const no = (o: Partial<Parameters<typeof verifyWebhook>[0]>) => (verifyWebhook({ secret: SECRET, headers: headers(), body: BODY, now: TS, ...o }) as any).reason;
  assert.equal(no({ body: BODY.replace("succeeded\"}", "failed\"}") }), "bad_signature");
  assert.equal(no({ secret: "whsec_other" }), "bad_signature");
  assert.equal(no({ headers: headers({ "testmind-webhook-timestamp": String(TS + 1) }) }), "bad_signature", "timestamp is signed");
  assert.equal(no({ headers: { "testmind-webhook-id": ID } }), "missing_headers");
  assert.equal(no({ now: TS + 301 }), "stale_timestamp");
  assert.equal(no({ now: TS - 301 }), "stale_timestamp");
});

test("replay protection: a valid delivery is accepted once; forged requests cannot poison the dedupe store", () => {
  const store = new InMemoryDedupe();
  assert.equal(verifyWebhook({ secret: SECRET, headers: headers(), body: "tampered", now: TS, dedupe: store }).ok, false);
  assert.equal(verifyWebhook({ secret: SECRET, headers: headers(), body: BODY, now: TS, dedupe: store }).ok, true, "the forged attempt did not burn the id");
  assert.deepEqual(verifyWebhook({ secret: SECRET, headers: headers(), body: BODY, now: TS, dedupe: store }), { ok: false, reason: "replayed" });
});
