import pricingCopy from "@/content/pricing.json";
import {
  featureRequiresPaidSubscription,
  PAID_FEATURE_KEYS,
  PAID_FEATURES,
  planIncludesFeature,
  type PaidFeature,
} from "@/modules/billing/features";
import { PLAN_CATALOG } from "@/modules/billing/plans";
import type { PaidPlanId, PlanId } from "@/modules/billing/types";

// What the pricing page and the plan picker list for paid features. A feature
// is listed on a plan only when the server reports its add-on installed and
// its switch on for every workspace (not only for named ones), and the
// catalogue (the mirror of plan_features, which the entitlement check
// reads) includes it in that plan. A plan with a trial says under each feature
// whether the trial includes it, as the entitlement check treats a trial: a
// paid-only feature is not included. A plan without a trial shows no note.

type MonthlyAiUse = {
  /** AI credits, for example "5,000". */
  credits: string;
  /** Questions, or summaries, about documents of 20 pages. */
  questions: string;
  /** Scanned pages. */
  scannedPages: string;
};

/**
 * The AI credits a plan includes every month, and about how much they cover
 * when all are used for one kind of work. The same for monthly and yearly
 * billing. Counted with 50 credits for a question or a summary and 10 for a
 * scanned page, a little above what they usually cost.
 */
const MONTHLY_AI_USE: Readonly<Record<PaidPlanId, MonthlyAiUse>> = {
  essential: { credits: "5,000", questions: "100", scannedPages: "500" },
  plus: { credits: "30,000", questions: "600", scannedPages: "3,000" },
  max: { credits: "200,000", questions: "4,000", scannedPages: "20,000" },
};

/** Null on a plan without AI, and where AI is not offered. */
export const monthlyAiUse = (
  planId: PlanId,
  offered: readonly string[],
): MonthlyAiUse | null => {
  if (planId === "free") return null;
  if (!offered.includes("ai_processing")) return null;
  if (!planIncludesFeature(planId, "ai_processing")) return null;
  return MONTHLY_AI_USE[planId];
};

export type ListedPaidFeature = {
  key: PaidFeature;
  name: string;
  /** On a plan with a trial: whether the trial includes the feature. */
  trialNote: string | null;
  /** How much of the feature the plan includes, for example questions to AI. */
  includedNote: string | null;
};

const includedNoteFor = (
  planId: PlanId,
  feature: PaidFeature,
  offered: readonly string[],
): string | null => {
  if (feature !== "ai_processing") return null;
  const included = monthlyAiUse(planId, offered);
  return included
    ? `About ${included.questions} AI questions, or ${included.scannedPages} scanned pages, every month`
    : null;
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
    includedNote: includedNoteFor(planId, feature, offered),
  }));
