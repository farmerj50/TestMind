// Licensing mode for EXISTING (human / system) execution paths:
//   off      - no metering, no decisions (kill switch for licensing itself)
//   observe  - meter + audit + decide, never block (DEFAULT)
//   enforce  - block the START of new root work that exceeds entitlements
// Machine principals (/v1) are always enforced regardless of this setting.
export type LicensingMode = "off" | "observe" | "enforce";

export function licensingMode(): LicensingMode {
  const v = (process.env.TM_LICENSING_MODE ?? "observe").trim().toLowerCase();
  return v === "off" || v === "enforce" ? v : "observe";
}

export class EntitlementError extends Error {
  readonly statusCode = 403;
  constructor(readonly code: "ENTITLEMENT_LIMIT" | "FEATURE_NOT_ENTITLED" | "LICENSE_INACTIVE" | "SEAT_LIMIT", message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "EntitlementError";
  }
}
