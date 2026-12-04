// Edition catalog: features + limits. A License's entitlementsJson may override any of them.
// Organizations without a license fall back to their existing PlanTier, preserving today's
// behaviour (no seat cap, no AI-job cap, run/project limits from config/plans.ts).
import type { PlanTier } from "@prisma/client";
import { getLimitsForPlan } from "../../config/plans.js";

export const EDITIONS = ["developer", "team", "enterprise", "oem"] as const;
export type Edition = (typeof EDITIONS)[number];

export const FEATURES = ["api_access", "autonomous_qe", "self_heal", "webhooks", "self_hosted", "oem_embedding", "sso"] as const;
export type Feature = (typeof FEATURES)[number];

/** null = unlimited. */
export type Limits = { seats: number | null; monthlyExecutions: number | null; monthlyAiJobs: number | null; projects: number | null };
export type EditionSpec = { features: Feature[]; limits: Limits };

export const EDITION_CATALOG: Record<Edition, EditionSpec> = {
  developer: { features: ["api_access", "autonomous_qe", "self_heal"], limits: { seats: 1, monthlyExecutions: 500, monthlyAiJobs: 100, projects: 3 } },
  team: { features: ["api_access", "autonomous_qe", "self_heal", "webhooks"], limits: { seats: 25, monthlyExecutions: 5000, monthlyAiJobs: 1000, projects: 50 } },
  enterprise: { features: ["api_access", "autonomous_qe", "self_heal", "webhooks", "self_hosted", "sso"], limits: { seats: null, monthlyExecutions: 100000, monthlyAiJobs: 20000, projects: null } },
  oem: { features: ["api_access", "autonomous_qe", "self_heal", "webhooks", "self_hosted", "sso", "oem_embedding"], limits: { seats: null, monthlyExecutions: 100000, monthlyAiJobs: 20000, projects: null } },
};

/** Unlicensed orgs: exactly today's capabilities, no machine API access. */
export function planFallback(plan: PlanTier): EditionSpec {
  const l = getLimitsForPlan(plan);
  const finite = (n: number) => (n >= Number.MAX_SAFE_INTEGER ? null : n);
  return { features: ["autonomous_qe", "self_heal"], limits: { seats: null, monthlyExecutions: finite(l.monthlyRuns), monthlyAiJobs: null, projects: finite(l.maxProjects) } };
}

export function applyOverrides(spec: EditionSpec, overrides: unknown): EditionSpec {
  const o = (overrides ?? {}) as { features?: { add?: string[]; remove?: string[] }; limits?: Partial<Record<keyof Limits, number | null>> };
  const features = new Set<Feature>(spec.features);
  for (const f of o.features?.add ?? []) if ((FEATURES as readonly string[]).includes(f)) features.add(f as Feature);
  for (const f of o.features?.remove ?? []) features.delete(f as Feature);
  const limits = { ...spec.limits };
  for (const k of Object.keys(limits) as Array<keyof Limits>) {
    const v = o.limits?.[k];
    if (v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0)) limits[k] = v;
  }
  return { features: [...features], limits };
}
