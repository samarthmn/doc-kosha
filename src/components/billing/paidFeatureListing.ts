import pricingCopy from "@/content/pricing.json";
import {
  featureRequiresPaidSubscription,
  PAID_FEATURE_KEYS,
  PAID_FEATURES,
  planIncludesFeature,
  type PaidFeature,
} from "@/modules/billing/features";
import { PLAN_CATALOG } from "@/modules/billing/plans";
import type { PlanId } from "@/modules/billing/types";

// What the pricing page and the plan picker list for paid features. A feature
// is listed on a plan only when the server reports its add-on installed and
// the catalogue (the mirror of plan_features, which the entitlement check
// reads) includes it in that plan. A plan with a trial shows the feature as
// included during the trial, as the entitlement check treats a trial, except
// a paid-only feature, which a trial does not include.

export type ListedPaidFeature = {
  key: PaidFeature;
  name: string;
  /** Set on a plan whose trial includes the feature. */
  trialNote: string | null;
};

export const listedPaidFeatures = (
  planId: PlanId,
  installed: readonly string[],
): readonly ListedPaidFeature[] =>
  PAID_FEATURE_KEYS.filter(
    (feature) =>
      installed.includes(feature) && planIncludesFeature(planId, feature),
  ).map((feature) => ({
    key: feature,
    name: PAID_FEATURES[feature].name,
    trialNote:
      PLAN_CATALOG[planId].hasTrial && !featureRequiresPaidSubscription(feature)
        ? pricingCopy.paidFeatures.trialNote
        : null,
  }));
