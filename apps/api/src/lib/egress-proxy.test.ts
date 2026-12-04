// Worker-side egress enforcement with a REAL browser: an approved local fixture loads, while a
// subresource, fetch(), WebSocket and a server-side REDIRECT toward a forbidden loopback service
// (stand-in for Redis/the API/cloud metadata) never reach it. Raw CONNECT/plain proxy requests to
// metadata/private addresses are refused too.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { chromium, type Browser } from "playwright";
import { startEgressProxy, type EgressProxy } from "./egress-proxy.js";

let fixture: http.Server, forbidden: http.Server, proxy: EgressProxy, browser: Browser;
let fixtureOrigin = "", forbiddenOrigin = "";
const forbiddenHits: string[] = [];
const savedEnv = { NODE_ENV: process.env.NODE_ENV, TM_OUTBOUND_DEV_FIXTURES: process.env.TM_OUTBOUND_DEV_FIXTURES };

before(async () => {
  forbidden = http.createServer((req, res) => { forbiddenHits.push(req.url ?? ""); res.end("internal secret"); });
  forbidden.on("connection", () => forbiddenHits.push("<tcp>"));
  await new Promise<void>((r) => forbidden.listen(0, "127.0.0.1", r));
  forbiddenOrigin = `http://127.0.0.1:${(forbidden.address() as net.AddressInfo).port}`;
  fixture = http.createServer((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: `${forbiddenOrigin}/via-redirect` }); res.end(); return; }
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Fixture</title><h1>ok</h1><img src="${forbiddenOrigin}/pixel.png">
      <script>
        window.fetchResult = fetch("${forbiddenOrigin}/api").then(() => "reached", () => "blocked");
        window.wsResult = new Promise((r) => { const ws = new WebSocket("${forbiddenOrigin.replace("http", "ws")}/ws"); ws.onopen = () => r("reached"); ws.onerror = () => r("blocked"); });
      </script>`);
  });
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
  fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  process.env.NODE_ENV = "development";
  process.env.TM_OUTBOUND_DEV_FIXTURES = fixtureOrigin; // only the fixture is approved
  proxy = await startEgressProxy();
  browser = await chromium.launch({ proxy: { server: proxy.url } });
});

after(async () => {
  await browser?.close();
  await proxy?.close();
  await new Promise((r) => fixture.close(r));
  await new Promise((r) => forbidden.close(r));
  for (const [k, v] of Object.entries(savedEnv)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

test("approved fixture loads; subresource, fetch, WebSocket and redirect to a forbidden loopback service are blocked", async () => {
  const page = await browser.newPage();
  const resp = await page.goto(fixtureOrigin + "/", { waitUntil: "load" });
  assert.equal(resp?.status(), 200);
  assert.equal(await page.title(), "Fixture");
  assert.equal(await page.evaluate("window.fetchResult"), "blocked");
  assert.equal(await page.evaluate("window.wsResult"), "blocked");
  // Redirect hop: route handlers never see it, the proxy does.
  const redirected = await page.goto(fixtureOrigin + "/redirect").then((r) => r?.status() ?? 0, () => -1);
  assert.notEqual(redirected, 200, "the redirect target must not be served");
  await page.close();
  assert.deepEqual(forbiddenHits, [], "the forbidden service never received a connection");
  const denied = proxy.stats().denied.map((d) => `${d.host}:${d.port}`);
  assert.ok(denied.includes(forbiddenOrigin.replace("http://", "")), JSON.stringify(proxy.stats()));
  assert.ok(proxy.stats().allowed >= 2);
});

test("raw CONNECT and plain proxy requests to metadata/private/loopback are refused", async () => {
  const port = Number(new URL(proxy.url).port);
  const connect = (target: string) => new Promise<string>((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = ""; s.on("data", (d) => { buf += d; s.destroy(); resolve(buf.split("\r\n")[0]); }); s.on("error", () => resolve("error"));
  });
  assert.match(await connect("169.254.169.254:80"), /403/);
  assert.match(await connect("[::ffff:7f00:1]:6379"), /403/);
  assert.match(await connect("10.0.0.1:443"), /403/);
  const plain = await new Promise<number>((resolve) => {
    http.get({ host: "127.0.0.1", port, path: "http://169.254.169.254/latest/meta-data/", headers: { host: "169.254.169.254" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on("error", () => resolve(-1));
  });
  assert.equal(plain, 403);
  assert.deepEqual(forbiddenHits, []);
});
