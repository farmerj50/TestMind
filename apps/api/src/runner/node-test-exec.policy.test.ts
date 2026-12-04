import assert from "node:assert/strict";
import test from "node:test";
import { shouldSkipLocalWebServer } from "./node-test-exec.js";

test("external URL runs do not start a repository-local web server", () => {
  assert.equal(shouldSkipLocalWebServer("https://app.example.test/login"), true);
  assert.equal(shouldSkipLocalWebServer("http://192.0.2.10:8080"), true);
});

test("localhost runs may still use the configured web server", () => {
  assert.equal(shouldSkipLocalWebServer("http://localhost:4173"), false);
  assert.equal(shouldSkipLocalWebServer("http://127.0.0.1:5173"), false);
  assert.equal(shouldSkipLocalWebServer("http://[::1]:4173"), false);
});
