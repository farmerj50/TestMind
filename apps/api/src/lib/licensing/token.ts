// Signed license credentials: tmlic1.<base64url(JSON payload)>.<base64url(Ed25519 signature)>.
// The private key exists only on the issuing control plane (TM_LICENSE_SIGNING_KEY, PEM); any
// installation can verify offline with the public keys (TM_LICENSE_PUBLIC_KEYS: {"kid":"PEM"}).
// A technical license credential does not by itself establish legal rights - see
// docs/commercial/DISTRIBUTION_PLAN.md.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import type { Edition } from "./editions.js";

export type LicensePayload = {
  v: 1;
  licenseId: string;
  orgId: string;
  edition: Edition;
  seats: number | null;
  entitlements: unknown;
  nbf: number; // epoch seconds
  exp: number; // epoch seconds
  graceDays: number;
  kid: string;
  installationId?: string;
};

export type VerifyResult =
  | { ok: true; payload: LicensePayload }
  | { ok: false; reason: "malformed" | "unknown_key" | "bad_signature" | "not_yet_valid" | "wrong_installation" };

const PREFIX = "tmlic1";
const b64u = (b: Buffer) => b.toString("base64url");

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function signLicense(payload: LicensePayload, privateKeyPem: string): string {
  const body = b64u(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = sign(null, Buffer.from(`${PREFIX}.${body}`), createPrivateKey(privateKeyPem));
  return `${PREFIX}.${body}.${b64u(sig)}`;
}

/** Verifies the signature and validity start. Expiry/grace is decided by the resolver (it needs "now" + policy). */
export function verifyLicense(token: string, publicKeys: Record<string, string | KeyObject>, opts: { now?: number; installationId?: string } = {}): VerifyResult {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: "malformed" };
  let payload: LicensePayload;
  try { payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return { ok: false, reason: "malformed" }; }
  if (!payload || payload.v !== 1 || typeof payload.kid !== "string" || typeof payload.exp !== "number") return { ok: false, reason: "malformed" };
  const key = publicKeys[payload.kid];
  if (!key) return { ok: false, reason: "unknown_key" };
  let valid = false;
  try { valid = verify(null, Buffer.from(`${PREFIX}.${parts[1]}`), typeof key === "string" ? createPublicKey(key) : key, Buffer.from(parts[2], "base64url")); } catch { valid = false; }
  if (!valid) return { ok: false, reason: "bad_signature" };
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (payload.nbf > now) return { ok: false, reason: "not_yet_valid" };
  if (payload.installationId && opts.installationId && payload.installationId !== opts.installationId) return { ok: false, reason: "wrong_installation" };
  return { ok: true, payload };
}

export function generateDevKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

export function configuredPublicKeys(): Record<string, string> {
  const raw = process.env.TM_LICENSE_PUBLIC_KEYS?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}
