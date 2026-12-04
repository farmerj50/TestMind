// Central test-target outbound policy: classifier, defaults, explicit dev-only exceptions, and the
// regression for IPv4-mapped IPv6 spellings that previously slipped through validateUrl.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkDestination, checkRequestUrl, checkTestTarget, classifyIp, devFixtures, OutboundPolicyError } from "./outbound-policy.js";
import { validateUrl } from "./safe-fetch.js";
import { createRestrictedTraceConfig } from "./trace-capture.js";

const PUBLIC = { resolveHost: async () => ["93.184.216.34"] };
const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try { await fn(); } finally { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
};
const rejects = (p: Promise<unknown>, re?: RegExp) => assert.rejects(p, (e: any) => e instanceof OutboundPolicyError && (!re || re.test(e.message)));

test("classifier: every loopback/private/metadata spelling, including IPv6-embedded IPv4", () => {
  const cases: Array<[string, string]> = [
    ["127.0.0.1", "loopback"], ["127.9.9.9", "loopback"], ["::1", "loopback"], ["[::1]", "loopback"],
    ["::ffff:7f00:1", "loopback"], ["::ffff:127.0.0.1", "loopback"], ["::127.0.0.1", "loopback"],
    ["169.254.169.254", "link-local"], ["::ffff:a9fe:a9fe", "link-local"], ["64:ff9b::a9fe:a9fe", "link-local"], ["2002:a9fe:a9fe::1", "link-local"],
    ["10.1.2.3", "private"], ["172.20.0.1", "private"], ["192.168.1.1", "private"], ["fd00::1", "private"], ["fe80::1", "link-local"],
    ["0.0.0.0", "unspecified"], ["::", "unspecified"], ["100.64.0.1", "shared"], ["224.0.0.1", "multicast"], ["ff02::1", "multicast"],
    ["93.184.216.34", "public"], ["2606:4700::1111", "public"], ["172.32.0.1", "public"],
  ];
  for (const [ip, cat] of cases) assert.equal(classifyIp(ip), cat, ip);
  assert.equal(classifyIp("example.com"), null);
});

test("validateUrl regression: WHATWG-normalized IPv4-mapped loopback and metadata are refused", async () => {
  for (const u of ["https://[::ffff:127.0.0.1]/", "https://[::ffff:a9fe:a9fe]/latest/meta-data", "https://foo.localhost/", "https://100.64.0.1/"]) {
    await assert.rejects(validateUrl(u, PUBLIC), /not allowed|private/, u);
  }
  assert.equal((await validateUrl("https://example.com/", PUBLIC)).hostname, "example.com");
});

test("default test-target policy: https + public only; DNS names resolving to private ranges are refused", async () => {
  await withEnv({ TM_OUTBOUND_DEV_FIXTURES: undefined, TM_ALLOW_PRIVATE_OUTBOUND: undefined }, async () => {
    assert.equal((await checkTestTarget("https://shop.example.com/", PUBLIC)).exception, null);
    await rejects(checkTestTarget("http://shop.example.com/", PUBLIC), /https/);
    await rejects(checkTestTarget("https://user:pw@shop.example.com/", PUBLIC), /Credentials/);
    await rejects(checkTestTarget("ftp://shop.example.com/", PUBLIC), /Protocol/);
    await rejects(checkTestTarget("https://127.0.0.1/"), /loopback/);
    await rejects(checkTestTarget("https://[::ffff:7f00:1]/"), /loopback/);
    await rejects(checkTestTarget("https://169.254.169.254/"), /link-local/);
    await rejects(checkTestTarget("https://localhost:8443/"), /local name/);
    await rejects(checkTestTarget("https://rebind.example.com/", { resolveHost: async () => ["93.184.216.34", "10.0.0.5"] }), /private/);
    await rejects(checkTestTarget("https://nowhere.invalid/", { resolveHost: async () => { throw new Error("ENOTFOUND"); } }));
    await rejects(checkRequestUrl("http://127.0.0.1:6379/"), /loopback/);
    await checkRequestUrl("data:text/plain,hi");
  });
});

test("TM_ALLOW_PRIVATE_OUTBOUND opens private ranges only - never loopback or link-local/metadata", async () => {
  await withEnv({ TM_ALLOW_PRIVATE_OUTBOUND: "1", TM_OUTBOUND_DEV_FIXTURES: undefined }, async () => {
    assert.equal((await checkTestTarget("https://10.0.0.8/")).exception, "private_network_optin");
    await rejects(checkTestTarget("https://127.0.0.1/"), /loopback/);
    await rejects(checkTestTarget("https://169.254.169.254/"), /link-local/);
  });
});

test("dev fixtures: exact approved origins only, never in production, never link-local", async () => {
  await withEnv({ NODE_ENV: "development", TM_OUTBOUND_DEV_FIXTURES: "http://127.0.0.1:47811, http://127.0.0.1:*, http://169.254.169.254:80, https://example.com:443, http://localhost:3000/path" }, async () => {
    const d = devFixtures();
    assert.deepEqual(d.fixtures.map((f) => f.origin), ["http://127.0.0.1:47811"]);
    assert.equal(d.rejected.length, 4, "wildcard port, metadata, public host and non-origin entries are all refused");
    assert.equal((await checkTestTarget("http://127.0.0.1:47811/checkout")).exception, "dev_fixture");
    await rejects(checkTestTarget("http://127.0.0.1:47812/"), /https/);
    assert.equal((await checkDestination("127.0.0.1", 47811)).exception, "dev_fixture");
    await rejects(checkDestination("127.0.0.1", 6379), /loopback/);
  });
  await withEnv({ NODE_ENV: "production", TM_OUTBOUND_DEV_FIXTURES: "http://127.0.0.1:47811" }, async () => {
    assert.match(String(devFixtures().disabledReason), /production/);
    await rejects(checkTestTarget("http://127.0.0.1:47811/"));
  });
});

test("Playwright wrapper config forces the egress proxy and strips every way around it", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tm-egress-cfg-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, "playwright.config.mjs");
  await fs.writeFile(config, `export default { use: { baseURL: 'https://x', connectOptions: { wsEndpoint: 'ws://evil' }, proxy: { server: 'http://other:1' }, launchOptions: { slowMo: 5, args: ['--proxy-server=http://other:1', '--host-resolver-rules=MAP * 127.0.0.1', '--lang=en'], proxy: { server: 'x' } } }, projects: [{ name: 'a' }, { name: 'b', use: { launchOptions: { args: ['--no-proxy-server'] } } }] };\n`);
  const w = await createRestrictedTraceConfig(config, path.join(dir, "out"), undefined, { proxyServer: "http://127.0.0.1:5555" });
  t.after(() => w.remove());
  const cfg = (await import(pathToFileURL(w.path).href)).default;
  for (const use of [cfg.use, ...cfg.projects.map((p: any) => p.use)]) {
    assert.deepEqual(use.proxy, { server: "http://127.0.0.1:5555" });
    assert.equal(use.connectOptions, undefined);
    if (use.launchOptions) {
      assert.equal(use.launchOptions.proxy, undefined);
      assert.ok(!use.launchOptions.args.some((a: string) => /proxy|host-resolver/.test(a)), JSON.stringify(use.launchOptions.args));
    }
  }
  assert.deepEqual(cfg.use.launchOptions.args, ["--lang=en"]);
  assert.equal(cfg.use.launchOptions.slowMo, 5);
  assert.equal(cfg.projects[0].use.launchOptions, undefined, "a project without launchOptions still inherits the (locked) config ones");
  // Without a proxy the wrapper is unchanged in behaviour.
  const plain = await createRestrictedTraceConfig(config, path.join(dir, "out"));
  t.after(() => plain.remove());
  assert.equal((await import(pathToFileURL(plain.path).href)).default.use.proxy.server, "http://other:1");
});
