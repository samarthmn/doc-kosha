import { PLAN_IDS, type PaidPlanId, type PlanId } from "./types";

// Paid features and the plans that include them. This mirrors the
// public.plan_features table (supabase/migrations/20261218100000_plan_features.sql);
// change both together. Access itself is decided on the server
// (hasWorkspaceFeature / workspace_has_feature), never from this catalogue in
// the browser. Pricing and the plan picker read it to list what a plan includes.

export const PAID_FEATURE_KEYS = ["audit_export"] as const;

export type PaidFeature = (typeof PAID_FEATURE_KEYS)[number];

export type PaidFeatureDefinition = {
  key: PaidFeature;
  /** Short catalogue name for pricing and plan lists. */
  name: string;
  /** Plans whose active subscription or unexpired trial includes the feature. */
  plans: readonly PaidPlanId[];
};

export const PAID_FEATURES: Readonly<
  Record<PaidFeature, PaidFeatureDefinition>
> = {
  audit_export: {
    key: "audit_export",
    name: "Audit log export",
    plans: ["essential", "plus", "max"],
  },
};

export const isPaidFeature = (value: unknown): value is PaidFeature =>
  typeof value === "string" &&
  (PAID_FEATURE_KEYS as readonly string[]).includes(value);

export const planIncludesFeature = (
  planId: PlanId,
  feature: PaidFeature,
): boolean =>
  (PAID_FEATURES[feature].plans as readonly PlanId[]).includes(planId);

export const paidFeaturesForPlan = (planId: PlanId): readonly PaidFeature[] =>
  PAID_FEATURE_KEYS.filter((feature) => planIncludesFeature(planId, feature));

/** Every (plan, feature) row the plan_features table is expected to hold. */
export const PLAN_FEATURE_ROWS: readonly {
  planId: PlanId;
  feature: PaidFeature;
}[] = PLAN_IDS.flatMap((planId) =>
  paidFeaturesForPlan(planId).map((feature) => ({ planId, feature })),
);
