import type { ExtensionPlanStanding } from "@dockosha/extension-api";

import { hasEntitlementNow } from "../entitlements";
import { mapWorkspaceSubscriptionRow } from "../subscriptionMapper";
import { PLAN_IDS, isPaidPlanId, type PlanId } from "../types";
import type { SubscriptionRow } from "./billingPeriod";

const isPlanId = (value: string): value is PlanId =>
  (PLAN_IDS as readonly string[]).includes(value);

/** The stored plan; one this version does not know counts as Free. */
export const readStoredPlanId = (row: SubscriptionRow | null): PlanId =>
  row && isPlanId(row.plan_id) ? row.plan_id : "free";

/**
 * A subscription that ended without a paid period: a trial the app started
 * without Stripe, or one whose last period ended with the trial.
 */
const endedWithTheTrial = (row: SubscriptionRow): boolean => {
  if (!row.trial_ends_at) return false;
  if (row.provider === "stripe" && !row.provider_subscription_id) return true;
  return (
    row.current_period_ends_at !== null &&
    new Date(row.current_period_ends_at).getTime() <=
      new Date(row.trial_ends_at).getTime()
  );
};

/**
 * Where the workspace stands with its paid plan. `hasEntitlementNow` decides
 * what counts as current, here as everywhere else.
 */
export const resolvePlanStanding = (
  row: SubscriptionRow | null,
  now: Date = new Date(),
): ExtensionPlanStanding => {
  const subscription = mapWorkspaceSubscriptionRow(row);
  if (!row || !subscription || !isPaidPlanId(readStoredPlanId(row))) {
    return "none";
  }
  switch (subscription.status) {
    case "trialing":
      return hasEntitlementNow(subscription, now) ? "trial" : "none";
    case "active":
      return hasEntitlementNow(subscription, now) ? "active" : "late";
    case "past_due":
      return "late";
    case "canceled":
    case "expired":
      return endedWithTheTrial(row) ? "none" : "ended";
    default:
      return "none";
  }
};
