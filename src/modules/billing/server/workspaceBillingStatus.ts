import "server-only";

import type { ExtensionWorkspaceBilling } from "@dockosha/extension-api";
import type Stripe from "stripe";

import { usesBillingPeriodDates } from "@/lib/changedPathSwitches";
import { getMonthlyPriceCents } from "../displayPrices";
import { normalizeStatus } from "../entitlements";
import { isPaidPlanId } from "../types";
import {
  hasSamePeriod,
  isStoredPeriodPaid,
  readPeriodPayment,
  readStoredPeriod,
  type SubscriptionPayload,
  type SubscriptionRow,
} from "./billingPeriod";
import { oneTimePaymentsAvailable } from "./oneTimeCheckout";
import { retrieveSubscription } from "./openSubscriptions";
import { readStoredPlanId, resolvePlanStanding } from "./planStanding";
import { getStripeConfig } from "./stripeClient";
import {
  buildWorkspaceSubscriptionPayload,
  claimSubscriptionPeriodCheck,
  readWorkspaceSubscription,
  saveWorkspaceSubscriptionIfUnchanged,
} from "./subscriptionSync";

// A workspace's plan, subscription and paid period, for the extension host
// (`billing.workspaceBilling`). Nothing here grants anything: the paid-feature
// decision stays `workspace_has_feature` (src/server/workspaceFeature.ts).
// The caller checks who may read it.

/** While the period or its payment is unknown, Stripe is asked this often. */
const PERIOD_CHECK_INTERVAL_MS = 10 * 60 * 1000;

/** The caller waits for the answer, so a slow Stripe is given up on early. */
const PERIOD_CHECK_REQUEST: Stripe.RequestOptions = {
  timeout: 3_000,
  maxNetworkRetries: 0,
};

/**
 * Whether Stripe knows more than the row: the period is empty (customers from
 * before the app stored it), it is over while the plan is still active, or
 * its invoice is not known to be paid.
 */
const needsPeriodCheck = (row: SubscriptionRow, now: Date): boolean => {
  if (!usesBillingPeriodDates()) return false;
  if (
    row.provider !== "stripe" ||
    !row.provider_subscription_id ||
    row.status !== "active" ||
    !isPaidPlanId(readStoredPlanId(row))
  ) {
    return false;
  }
  const period = readStoredPeriod(row);
  if (period && period.end > now.getTime() && isStoredPeriodPaid(row)) {
    return false;
  }
  if (!row.period_checked_at) return true;
  const checkedAt = new Date(row.period_checked_at).getTime();
  return !(now.getTime() - checkedAt < PERIOD_CHECK_INTERVAL_MS);
};

/**
 * Reads the period from Stripe and saves it, one request at a time. It never
 * takes access away: without an answer, or when Stripe says the subscription
 * is no longer active, the row stays as it is. The message about that change
 * is what ends the plan.
 */
const refreshBillingPeriod = async (
  row: SubscriptionRow,
  now: Date,
): Promise<SubscriptionRow> => {
  const { workspace_id: workspaceId, provider_subscription_id: id } = row;
  try {
    const claimed = await claimSubscriptionPeriodCheck(row, now);
    if (!claimed || !id) return row;

    const { stripe, mode } = getStripeConfig();
    const subscription = await retrieveSubscription(
      stripe,
      id,
      PERIOD_CHECK_REQUEST,
    );
    if (subscription?.status !== "active") {
      console.warn("[billing] Stripe has no active subscription to read", {
        workspaceId,
        status: subscription?.status ?? "missing",
      });
      return claimed;
    }

    const payload = buildWorkspaceSubscriptionPayload(
      workspaceId,
      subscription,
      mode,
    );
    if (!readStoredPeriod(payload)) return claimed;
    const next: SubscriptionPayload = {
      ...payload,
      ...(await readPeriodPayment(
        stripe,
        payload,
        claimed,
        PERIOD_CHECK_REQUEST,
      )),
      // Also after a failed answer, so the next caller does not ask at once.
      period_checked_at: claimed.period_checked_at,
    };
    if (
      hasSamePeriod(next, claimed) &&
      next.plan_id === claimed.plan_id &&
      next.billing_interval === claimed.billing_interval &&
      !next.paid_period_started_at
    ) {
      return claimed;
    }
    // A message that was saved meanwhile is newer than this answer.
    return (
      (await saveWorkspaceSubscriptionIfUnchanged(next, claimed)) ??
      (await readWorkspaceSubscription(workspaceId)) ??
      claimed
    );
  } catch (error) {
    console.error("[billing] could not read the billing period from Stripe", {
      workspaceId,
      error,
    });
    return row;
  }
};

/**
 * Whether the stored period is paid. A plan the owner of the service granted
 * by hand has no invoice: nothing is due for a period it names.
 */
const isPeriodPaid = (row: SubscriptionRow): boolean =>
  row.provider === "manual" ? row.status === "active" : isStoredPeriodPaid(row);

const describeBilling = (
  workspaceId: string,
  row: SubscriptionRow | null,
  now: Date,
): ExtensionWorkspaceBilling => {
  const planId = readStoredPlanId(row);
  const billingInterval = row?.billing_interval === "year" ? "year" : "month";
  const standing = resolvePlanStanding(row, now);
  // The dates of a trial, or of a plan that is over, are no paid period.
  const period =
    row && (standing === "active" || standing === "late")
      ? readStoredPeriod(row)
      : null;
  return {
    workspaceId,
    planId,
    billingInterval,
    status: normalizeStatus(row?.status),
    paidActive: standing === "active",
    trialActive: standing === "trial",
    trialEndsAt: row?.trial_ends_at ?? null,
    currentPeriodEndsAt: row?.current_period_ends_at ?? null,
    cancelAtPeriodEnd: row?.cancel_at_period_end === true,
    standing,
    periodStartedAt: period ? new Date(period.start).toISOString() : null,
    periodEndsAt: period ? new Date(period.end).toISOString() : null,
    periodPaid: row !== null && period !== null && isPeriodPaid(row),
    monthlyPriceCents: isPaidPlanId(planId)
      ? getMonthlyPriceCents(planId, billingInterval)
      : null,
    canPurchase: standing === "active" && oneTimePaymentsAvailable(),
  };
};

/**
 * The workspace's billing status, or null when it could not be read. A
 * workspace without a subscription row is on `free` with status `none`.
 *
 * When the paid period is not known yet, it is read from Stripe first, at
 * most every 10 minutes for one workspace. That can take some seconds, so do
 * not call this while a page renders. If it fails, the period stays unknown
 * and the plan keeps its access.
 */
export const readWorkspaceBillingStatus = async (
  workspaceId: string,
  now: Date = new Date(),
): Promise<ExtensionWorkspaceBilling | null> => {
  try {
    const row = await readWorkspaceSubscription(workspaceId);
    const current =
      row && needsPeriodCheck(row, now)
        ? await refreshBillingPeriod(row, now)
        : row;
    return describeBilling(workspaceId, current, now);
  } catch (error) {
    console.error("[billing] workspace subscription read failed", {
      workspaceId,
      error,
    });
    return null;
  }
};
