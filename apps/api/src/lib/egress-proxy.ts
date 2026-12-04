// Worker-side egress enforcement for browsers driven against test targets.
//
// A per-run HTTP/CONNECT proxy on 127.0.0.1. Playwright is forced to use it (lib/trace-capture.ts
// wrapper config; Playwright also proxies loopback for Chromium by default), so EVERY browser
// connection (navigations, redirect hops, subresources, fetch/XHR, WebSockets) is checked
// against lib/outbound-policy.ts checkDestination(). The upstream socket is connected to the
// exact address that was checked, so DNS rebinding between check and connect is not possible.
import http from "node:http";
import net from "node:net";
import { checkDestination, type PolicyOptions } from "./outbound-policy.js";

export type EgressDecision = { host: string; port: number; allowed: boolean; reason?: string };
export type EgressProxy = { url: string; close(): Promise<void>; stats(): { allowed: number; denied: EgressDecision[] } };

const HOP = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);
const MAX_DENIED_RECORDED = 200;

function splitHostPort(authority: string): { host: string; port: number } | null {
  const m = authority.match(/^\[([^\]]+)\]:(\d{1,5})$/) ?? authority.match(/^([^:]+):(\d{1,5})$/);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1], port } : null;
}

export async function startEgressProxy(opts: PolicyOptions & { idleTimeoutMs?: number; onDecision?: (d: EgressDecision) => void; onlyOrigin?: string } = {}): Promise<EgressProxy> {
  let allowed = 0;
  const denied: EgressDecision[] = [];
  const sockets = new Set<net.Socket>();
  const decide = async (host: string, port: number) => {
    try {
      if (opts.onlyOrigin) {
        const target = new URL(opts.onlyOrigin);
        if (host !== target.hostname.replace(/^\[(.*)\]$/, '$1') || port !== Number(target.port || (target.protocol === 'https:' ? 443 : 80))) throw new Error('Destination is outside the authorized repair fixture');
      }
      const r = await checkDestination(host, port, opts);
      allowed++;
      opts.onDecision?.({ host, port, allowed: true });
      return r.addresses[0];
    } catch (err: any) {
      const d = { host, port, allowed: false, reason: String(err?.message ?? err).slice(0, 200) };
      if (denied.length < MAX_DENIED_RECORDED) denied.push(d);
      opts.onDecision?.(d);
      return null;
    }
  };
  const idle = opts.idleTimeoutMs ?? 120_000;

  const server = http.createServer(async (req, res) => {
    // Plain-HTTP proxying: the request line carries an absolute http:// URL.
    let target: URL;
    try { target = new URL(String(req.url)); } catch { res.writeHead(400).end("Bad proxy request"); return; }
    if (target.protocol !== "http:") { res.writeHead(400).end("Only http:// is proxied directly; use CONNECT"); return; }
    const port = Number(target.port || 80);
    const address = await decide(target.hostname.replace(/^\[(.*)\]$/, "$1"), port);
    if (!address) { res.writeHead(403, { "content-type": "text/plain" }).end("Blocked by TestMind outbound policy"); return; }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
    headers.host = target.host;
    const upstream = http.request({ host: address, port, method: req.method, path: target.pathname + target.search, headers, setHost: false, timeout: idle }, (up) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP.has(k.toLowerCase()) && v !== undefined) out[k] = v;
      res.writeHead(up.statusCode ?? 502, out);
      up.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502).end("Upstream error"); else res.destroy(); });
    req.pipe(upstream);
  });

  // TLS and WebSocket traffic: CONNECT host:port, checked and pinned the same way.
  server.on("connect", async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    const hp = splitHostPort(String(req.url));
    if (!hp) { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    const address = await decide(hp.host, hp.port);
    if (!address) { client.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by TestMind outbound policy"); return; }
    const upstream = net.connect({ host: address, port: hp.port });
    sockets.add(upstream);
    upstream.setTimeout(idle, () => upstream.destroy());
    upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
    upstream.on("error", () => { if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  // Upgrade requests sent in plain-proxy form are not tunnelled; browsers use CONNECT for ws://.
  server.on("upgrade", (_req, socket: net.Socket) => { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  server.maxConnections = 512;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  server.unref(); // never keeps a worker process alive on its own
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    stats: () => ({ allowed, denied: [...denied] }),
    close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}
