// Central outbound policy for TEST TARGETS: the application URLs that suite executions and
// autonomous QE drive a real browser against, and every connection those browsers make.
//
// One rule set, used at every layer:
//   - API admission (/v1 + UI routes) ............ checkTestTarget(baseUrl)
//   - operator worker (resolved target, crawl) .... checkTestTarget / checkRequestUrl
//   - test-run worker (Playwright) ................ egress proxy -> checkDestination(host, port)
//
// Default: https only; loopback, private, link-local (cloud metadata), CGNAT, multicast and
// reserved addresses are refused, including every IPv4-mapped / NAT64 / 6to4 IPv6 spelling and
// DNS names that resolve to them. Exceptions are explicit:
//   - TM_OUTBOUND_DEV_FIXTURES: exact scheme://host:port origins of approved local fixtures.
//     Ignored when NODE_ENV=production. Hosts must be loopback or private; never link-local.
//   - TM_ALLOW_PRIVATE_OUTBOUND (existing opt-in): private ranges (RFC1918 / ULA) only. It never
//     opens loopback, link-local/metadata, or any other special-purpose range for test targets.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type IpCategory = "public" | "loopback" | "private" | "link-local" | "unspecified" | "shared" | "multicast" | "reserved";

export class OutboundPolicyError extends Error {
  readonly code = "outbound_target_rejected";
  /** True when the only problem is that the name did not resolve (nothing could be reached). */
  readonly unresolved: boolean;
  constructor(message: string, opts: { unresolved?: boolean } = {}) { super(message); this.name = "OutboundPolicyError"; this.unresolved = !!opts.unresolved; }
}

const V4_RANGES: Array<[string, number, IpCategory]> = [
  ["0.0.0.0", 8, "unspecified"], ["10.0.0.0", 8, "private"], ["100.64.0.0", 10, "shared"],
  ["127.0.0.0", 8, "loopback"], ["169.254.0.0", 16, "link-local"], ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "reserved"], ["192.168.0.0", 16, "private"], ["198.18.0.0", 15, "reserved"],
  ["224.0.0.0", 4, "multicast"], ["240.0.0.0", 4, "reserved"],
];
const v4Int = (ip: string) => ip.split(".").reduce((n, o) => ((n << 8) | Number(o)) >>> 0, 0);
const V4_COMPILED = V4_RANGES.map(([base, bits, cat]) => ({ base: v4Int(base), mask: bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0, cat }));

function classifyV4(ip: string): IpCategory {
  const n = v4Int(ip);
  for (const r of V4_COMPILED) if (((n & r.mask) >>> 0) === r.base) return r.cat;
  return "public";
}

/** Expands an IPv6 literal (with optional embedded dotted IPv4) to 8 16-bit groups. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().split("%")[0];
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    if (isIP(dotted[1]) !== 4) return null;
    const n = v4Int(dotted[1]);
    s = s.slice(0, -dotted[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}
const groupsToV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

function classifyV6(ip: string): IpCategory {
  const g = v6Groups(ip);
  if (!g) return "reserved"; // unparseable: fail closed
  if (g.every((x) => x === 0)) return "unspecified";
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback";
  // IPv4-mapped ::ffff:a.b.c.d (WHATWG prints it as ::ffff:7f00:1), IPv4-compatible ::a.b.c.d,
  // NAT64 64:ff9b::/96 and 6to4 2002::/16 all embed an IPv4 address: classify that address.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return classifyV4(groupsToV4(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return classifyV4(groupsToV4(g[6], g[7]));
  if (g[0] === 0x2002) return classifyV4(groupsToV4(g[1], g[2]));
  if ((g[0] & 0xfe00) === 0xfc00) return "private"; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return "link-local"; // fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return "private"; // fec0::/10 (deprecated site-local)
  if ((g[0] & 0xff00) === 0xff00) return "multicast";
  return "public";
}

/** Category of an IP literal (brackets allowed); null when `host` is not an IP literal. */
export function classifyIp(host: string): IpCategory | null {
  const h = host.replace(/^\[(.*)\]$/, "$1");
  const v = isIP(h.split("%")[0]);
  if (v === 4) return classifyV4(h);
  if (v === 6) return classifyV6(h);
  return null;
}

const normalizeHost = (host: string) => host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
/** Names that always mean "this machine", regardless of DNS. */
export const isLocalName = (host: string) => { const h = normalizeHost(host); return h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain"; };

const parseBool = (v: string | undefined) => ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());

// ── Explicit development-only exceptions ─────────────────────────────────────
export type DevFixture = { protocol: "http:" | "https:"; host: string; port: string; origin: string };

/** Parses TM_OUTBOUND_DEV_FIXTURES. Returns [] in production. Invalid entries are reported, never widened. */
export function devFixtures(env: NodeJS.ProcessEnv = process.env): { fixtures: DevFixture[]; rejected: string[]; disabledReason: string | null } {
  const raw = String(env.TM_OUTBOUND_DEV_FIXTURES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!raw.length) return { fixtures: [], rejected: [], disabledReason: null };
  if (env.NODE_ENV === "production") return { fixtures: [], rejected: raw, disabledReason: "TM_OUTBOUND_DEV_FIXTURES is ignored when NODE_ENV=production" };
  const fixtures: DevFixture[] = [], rejected: string[] = [];
  for (const entry of raw) {
    try {
      const u = new URL(entry);
      const host = normalizeHost(u.hostname);
      const cat = classifyIp(host) ?? (isLocalName(host) ? "loopback" : null);
      // Exact origin only: explicit port, no path/credentials, and only loopback/private hosts.
      const exactOrigin = /^https?:\/\/[^/@]+:\d+\/?$/i.test(entry);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || !exactOrigin || !u.port || (cat !== "loopback" && cat !== "private")) { rejected.push(entry); continue; }
      fixtures.push({ protocol: u.protocol, host, port: u.port, origin: `${u.protocol}//${u.host}` });
    } catch { rejected.push(entry); }
  }
  return { fixtures, rejected, disabledReason: null };
}

function matchFixture(host: string, port: string | number, protocol?: string): DevFixture | null {
  const h = normalizeHost(host), p = String(port);
  return devFixtures().fixtures.find((f) => f.host === h && f.port === p && (!protocol || f.protocol === protocol)) ?? null;
}

/** Status for health/diagnostics. Never includes anything secret. */
export function outboundPolicyStatus() {
  const d = devFixtures();
  return { devFixtures: d.fixtures.map((f) => f.origin), rejectedDevFixtures: d.rejected, devFixturesDisabledReason: d.disabledReason, privateNetworkOptIn: parseBool(process.env.TM_ALLOW_PRIVATE_OUTBOUND) };
}

// ── Checks ────────────────────────────────────────────────────────────────────
export type PolicyOptions = { resolveHost?: (host: string) => Promise<string[]> };
export type Exception = "dev_fixture" | "private_network_optin" | null;

const allowedCategory = (cat: IpCategory): Exception | false => {
  if (cat === "public") return null;
  if (cat === "private" && parseBool(process.env.TM_ALLOW_PRIVATE_OUTBOUND)) return "private_network_optin";
  return false;
};

async function resolve(host: string, opts: PolicyOptions): Promise<string[]> {
  if (classifyIp(host)) return [host.replace(/^\[(.*)\]$/, "$1")];
  try { return opts.resolveHost ? await opts.resolveHost(host) : (await dnsLookup(host, { all: true, verbatim: true })).map((r) => r.address); }
  catch { throw new OutboundPolicyError(`Host '${host}' could not be resolved`, { unresolved: true }); }
}

/**
 * Destination check for ONE connection (any scheme): the host must be an approved dev fixture
 * (exact host:port) or resolve ONLY to permitted addresses. Returns the addresses to connect to,
 * so callers pin the connection to what was checked (no DNS rebinding between check and use).
 */
export async function checkDestination(host: string, port: string | number, opts: PolicyOptions = {}): Promise<{ addresses: string[]; exception: Exception }> {
  const h = normalizeHost(host);
  if (!h) throw new OutboundPolicyError("Empty host");
  const fixture = matchFixture(h, port);
  if (fixture) return { addresses: await resolve(h, opts), exception: "dev_fixture" };
  if (isLocalName(h)) throw new OutboundPolicyError(`Host '${h}' is a local name and is not an approved fixture`);
  const addresses = await resolve(h, opts);
  if (!addresses.length) throw new OutboundPolicyError(`Host '${h}' did not resolve`, { unresolved: true });
  let exception: Exception = null;
  for (const a of addresses) {
    const cat = classifyIp(a) ?? "reserved";
    const ok = allowedCategory(cat);
    if (ok === false) throw new OutboundPolicyError(`Host '${h}' resolves to a ${cat} address`);
    exception = exception ?? ok;
  }
  return { addresses, exception };
}

const defaultPort = (u: URL) => u.port || (u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80");

/**
 * Test-target check (entry URL of a suite execution or autonomous QE run): https only (http only
 * for an approved dev fixture), no embedded credentials, destination allowed by checkDestination.
 */
export async function checkTestTarget(raw: string, opts: PolicyOptions = {}): Promise<{ url: URL; exception: Exception }> {
  let u: URL;
  try { u = new URL(String(raw ?? "").trim()); } catch { throw new OutboundPolicyError("Target is not a valid URL"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new OutboundPolicyError(`Protocol '${u.protocol}' is not allowed for test targets`);
  if (u.username || u.password) throw new OutboundPolicyError("Credentials must not be embedded in the target URL; use a credential reference");
  const port = defaultPort(u);
  const fixture = matchFixture(u.hostname, port, u.protocol);
  if (!fixture && u.protocol !== "https:") throw new OutboundPolicyError("Test targets must use https (http is allowed only for an approved development fixture)");
  const { exception } = await checkDestination(u.hostname, port, opts);
  return { url: u, exception };
}

/**
 * Per-request check used by in-process browsers (crawler route guard): http/https/ws/wss to an
 * allowed destination. Non-network schemes (data:, blob:, about:) never reach the network.
 */
export async function checkRequestUrl(raw: string, opts: PolicyOptions = {}): Promise<void> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new OutboundPolicyError("Invalid request URL"); }
  if (["data:", "blob:", "about:"].includes(u.protocol)) return;
  if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) throw new OutboundPolicyError(`Protocol '${u.protocol}' is not allowed`);
  if (u.username || u.password) throw new OutboundPolicyError("Credentials must not be embedded in request URLs");
  await checkDestination(u.hostname, defaultPort(u), opts);
}
