import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { classifyIp, isLocalName } from "./outbound-policy.js";

export type SafeFetchPolicy = {
  allowHttp?: boolean;
  allowPrivateHosts?: boolean;
  allowedHosts?: string[];
  maxRedirects?: number;
  resolveHost?: (hostname: string) => Promise<string[]>;
};

const parseBoolean = (value: string | undefined, fallback: boolean) => {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  return fallback;
};

// Single classifier shared with the test-target policy (lib/outbound-policy.ts). It also covers
// spellings the old regexes missed: WHATWG prints [::ffff:127.0.0.1] as [::ffff:7f00:1], plus
// NAT64/6to4-embedded IPv4, CGNAT, multicast and *.localhost names.
const isLocalHost = (hostname: string) => {
  if (hostname === "0.0.0.0" || isLocalName(hostname)) return true;
  const cat = classifyIp(hostname);
  return cat !== null && cat !== "public";
};

const resolveHostAddresses = async (
  hostname: string,
  resolver?: (hostname: string) => Promise<string[]>
): Promise<string[]> => {
  if (isIP(hostname)) return [hostname];
  if (resolver) return resolver(hostname);
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
};

// Exported so other server-side outbound-navigation code (e.g. the self-heal live-page
// probe, which drives a real headless browser rather than fetch()) can reuse the same
// loopback/private/link-local destination checks instead of duplicating the threat model.
export async function validateUrl(rawUrl: string, policy: SafeFetchPolicy = {}): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid outbound URL.");
  }

  const allowHttp = policy.allowHttp ?? false;
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error("Outbound URL protocol is not allowed.");
  }

  // WHATWG URL retains brackets around IPv6 literals in `hostname` on supported Node
  // versions. Strip them before `isIP`/private-range checks so ::1 cannot fall through to DNS.
  const hostname = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  const allowPrivateHosts = policy.allowPrivateHosts ?? parseBoolean(process.env.TM_ALLOW_PRIVATE_OUTBOUND, false);
  if (!allowPrivateHosts && isLocalHost(hostname)) {
    throw new Error("Outbound URL host is not allowed.");
  }

  const allowedHosts = policy.allowedHosts?.map((h) => h.toLowerCase()).filter(Boolean) ?? [];
  if (allowedHosts.length > 0) {
    const ok = allowedHosts.some((entry) => hostname === entry || hostname.endsWith(`.${entry}`));
    if (!ok) throw new Error(`Outbound URL host '${hostname}' is not in allowlist.`);
  }

  if (!allowPrivateHosts) {
    const resolvedAddresses = await resolveHostAddresses(hostname, policy.resolveHost);
    if (
      resolvedAddresses.some((address) => {
        const normalized = String(address ?? "").trim().toLowerCase();
        return normalized ? isLocalHost(normalized) : false;
      })
    ) {
      throw new Error("Outbound URL host resolves to a private/local address.");
    }
  }

  return parsed;
}

export async function safeFetch(
  rawUrl: string,
  init?: RequestInit,
  policy?: SafeFetchPolicy
): Promise<Response> {
  const mergedPolicy: SafeFetchPolicy = {
    allowHttp: false,
    allowPrivateHosts: false,
    maxRedirects: 5,
    ...policy,
  };
  let currentUrl = (await validateUrl(rawUrl, mergedPolicy)).toString();
  const redirects = Number.isFinite(mergedPolicy.maxRedirects)
    ? Math.max(0, Math.trunc(mergedPolicy.maxRedirects as number))
    : 5;

  for (let i = 0; i <= redirects; i++) {
    const response = await fetch(currentUrl, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (!location) return response;
    const nextUrl = new URL(location, currentUrl).toString();
    currentUrl = (await validateUrl(nextUrl, mergedPolicy)).toString();
  }

  throw new Error("Too many redirects while fetching outbound URL.");
}
