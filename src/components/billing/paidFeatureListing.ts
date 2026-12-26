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
// its switch on for every workspace (not only for named ones), and the
// catalogue (the mirror of plan_features, which the entitlement check
// reads) includes it in that plan. A plan with a trial says under each feature
// whether the trial includes it, as the entitlement check treats a trial: a
// paid-only feature is not included. A plan without a trial shows no note.

export type ListedPaidFeature = {
  key: PaidFeature;
  name: string;
  /** On a plan with a trial: whether the trial includes the feature. */
  trialNote: string | null;
};

const trialNoteFor = (planId: PlanId, feature: PaidFeature): string | null => {
  if (!PLAN_CATALOG[planId].hasTrial) return null;
  return featureRequiresPaidSubscription(feature)
    ? pricingCopy.paidFeatures.trialExcludedNote
    : pricingCopy.paidFeatures.trialNote;
};

export const listedPaidFeatures = (
  planId: PlanId,
  offered: readonly string[],
): readonly ListedPaidFeature[] =>
  PAID_FEATURE_KEYS.filter(
    (feature) =>
      offered.includes(feature) && planIncludesFeature(planId, feature),
  ).map((feature) => ({
    key: feature,
    name: PAID_FEATURES[feature].name,
    trialNote: trialNoteFor(planId, feature),
  }));
