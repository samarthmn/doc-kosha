import { PLAN_IDS, type PaidPlanId, type PlanId } from "./types";

// Paid features and the plans that include them. This mirrors the
// public.plan_features table (supabase/migrations/20261218100000_plan_features.sql
// and 20261222100100_paid_feature_eligibility.sql); change both together.
// Access itself is decided on the server (getFeatureAccess /
// hasWorkspaceFeature / workspace_has_feature), never from this catalogue in
// the browser. Pricing and the plan picker read it to list what a plan includes.

export const PAID_FEATURE_KEYS = [
  "audit_export",
  "rest_api",
  "mcp_access",
  "ai_processing",
] as const;

export type PaidFeature = (typeof PAID_FEATURE_KEYS)[number];

export type PaidFeatureDefinition = {
  key: PaidFeature;
  /** Short catalogue name for pricing and plan lists. */
  name: string;
  /** Plans that include the feature. */
  plans: readonly PaidPlanId[];
  /**
   * True: only an active subscription inside its current period includes the
   * feature; a trial does not. False: an unexpired trial of a listed plan
   * includes it too. Mirrors plan_features.requires_paid_subscription.
   */
  requiresPaidSubscription: boolean;
  /**
   * True: Core itself serves the feature, so it counts as installed without
   * an add-on. False: it is installed only when the linked add-on's manifest
   * lists the key.
   */
  coreNative: boolean;
};

export const PAID_FEATURES: Readonly<
  Record<PaidFeature, PaidFeatureDefinition>
> = {
  audit_export: {
    key: "audit_export",
    name: "Audit log export",
    plans: ["essential", "plus", "max"],
    requiresPaidSubscription: false,
    coreNative: false,
  },
  rest_api: {
    key: "rest_api",
    name: "REST API access",
    plans: ["essential", "plus", "max"],
    requiresPaidSubscription: true,
    coreNative: false,
  },
  mcp_access: {
    key: "mcp_access",
    name: "MCP access",
    plans: ["essential", "plus", "max"],
    requiresPaidSubscription: true,
    coreNative: false,
  },
  ai_processing: {
    key: "ai_processing",
    name: "AI document processing",
    plans: ["essential", "plus", "max"],
    requiresPaidSubscription: true,
    coreNative: false,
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

/** True when a trial does not include the feature (paying subscriptions only). */
export const featureRequiresPaidSubscription = (
  feature: PaidFeature,
): boolean => PAID_FEATURES[feature].requiresPaidSubscription;

/** True when Core serves the feature itself, with or without an add-on. */
export const isCoreNativeFeature = (feature: PaidFeature): boolean =>
  PAID_FEATURES[feature].coreNative;

/** Every (plan, feature) row the plan_features table is expected to hold. */
export const PLAN_FEATURE_ROWS: readonly {
  planId: PlanId;
  feature: PaidFeature;
  requiresPaidSubscription: boolean;
}[] = PLAN_IDS.flatMap((planId) =>
  paidFeaturesForPlan(planId).map((feature) => ({
    planId,
    feature,
    requiresPaidSubscription: featureRequiresPaidSubscription(feature),
  })),
);
