// TestMind operator license administration (never exposed over HTTP).
//
//   tsx src/scripts/license-admin.ts keygen-dev
//   tsx src/scripts/license-admin.ts issue   --org <orgId> --edition team --expires 2027-12-31 [--seats 25] [--grace 7] [--installation <id>]
//   tsx src/scripts/license-admin.ts renew   --license <id> --expires 2028-12-31
//   tsx src/scripts/license-admin.ts suspend|reactivate|revoke --license <id> [--reason "..."]
//   tsx src/scripts/license-admin.ts list    --org <orgId>
//   tsx src/scripts/license-admin.ts activate --token <tmlic1...> --installation <id>   (self-hosted import)
//
// issue/renew need TM_LICENSE_SIGNING_KEY (PEM) and TM_LICENSE_KID. The private key is never printed.
// The signed token is printed ONCE on stdout for hand-over to the customer.
import { prisma } from "../prisma.js";
import { activateLicenseToken, issueLicense, renewLicense, setLicenseStatus } from "../lib/licensing/admin.js";
import { configuredPublicKeys, generateDevKeyPair } from "../lib/licensing/token.js";
import type { Edition } from "../lib/licensing/editions.js";

const [cmd, ...rest] = process.argv.slice(2);
const arg = (n: string) => { const i = rest.indexOf(`--${n}`); return i > -1 ? rest[i + 1] : undefined; };
const actor = { type: "system" as const, id: process.env.TM_OPERATOR_ID ?? "license-admin" };
const signing = () => {
  const pem = process.env.TM_LICENSE_SIGNING_KEY?.replace(/\\n/g, "\n");
  const kid = process.env.TM_LICENSE_KID;
  if (!pem || !kid) throw new Error("TM_LICENSE_SIGNING_KEY and TM_LICENSE_KID are required");
  return { signingKeyPem: pem, kid };
};

try {
  switch (cmd) {
    case "keygen-dev": {
      const k = generateDevKeyPair();
      console.log("# DEVELOPMENT KEYS ONLY - generate production keys in your secret manager.");
      console.log(`TM_LICENSE_KID=dev-${Date.now()}`);
      console.log(`TM_LICENSE_SIGNING_KEY="${k.privateKeyPem.replace(/\n/g, "\\n")}"`);
      console.log(`# public key for TM_LICENSE_PUBLIC_KEYS (JSON {"<kid>": "<pem>"}):\n${k.publicKeyPem}`);
      break;
    }
    case "issue": {
      const { license, token } = await issueLicense({ orgId: arg("org")!, edition: arg("edition") as Edition, seats: arg("seats") ? Number(arg("seats")) : null, expiresAt: new Date(arg("expires")!), graceDays: arg("grace") ? Number(arg("grace")) : 7, installationId: arg("installation"), ...signing(), actor });
      console.log(JSON.stringify({ licenseId: license.id, edition: license.edition, expiresAt: license.expiresAt }, null, 2));
      console.log(`\nLICENSE TOKEN (shown once):\n${token}`);
      break;
    }
    case "renew": {
      const { license, token } = await renewLicense({ licenseId: arg("license")!, expiresAt: new Date(arg("expires")!), ...signing(), actor });
      console.log(JSON.stringify({ licenseId: license.id, expiresAt: license.expiresAt }, null, 2));
      console.log(`\nRENEWED LICENSE TOKEN (shown once):\n${token}`);
      break;
    }
    case "suspend": case "reactivate": case "revoke": {
      const status = cmd === "suspend" ? "suspended" : cmd === "revoke" ? "revoked" : "active";
      const l = await setLicenseStatus({ licenseId: arg("license")!, status, reason: arg("reason"), actor });
      console.log(JSON.stringify({ licenseId: l.id, status: l.status }, null, 2));
      break;
    }
    case "list": {
      console.log(JSON.stringify(await prisma.license.findMany({ where: { orgId: arg("org") }, select: { id: true, edition: true, status: true, seats: true, startsAt: true, expiresAt: true, graceDays: true, revokedAt: true } }), null, 2));
      break;
    }
    case "activate": {
      const l = await activateLicenseToken({ token: arg("token")!, publicKeys: configuredPublicKeys(), installationId: arg("installation") ?? process.env.TM_INSTALLATION_ID ?? "default", actor });
      console.log(JSON.stringify({ licenseId: l.id, orgId: l.orgId, edition: l.edition, expiresAt: l.expiresAt }, null, 2));
      break;
    }
    default:
      console.error("usage: keygen-dev | issue | renew | suspend | reactivate | revoke | list | activate");
      process.exitCode = 2;
  }
} catch (err: any) {
  console.error(`license-admin: ${err?.message ?? err}`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
