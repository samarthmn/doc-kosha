import "server-only";

import type {
  ExtensionPeriodState,
  ExtensionWorkspaceBilling,
} from "@dockosha/extension-api";
import type Stripe from "stripe";

import { usesBillingPeriodDates } from "@/lib/changedPathSwitches";
import { getMonthlyPriceCents } from "../displayPrices";
import { normalizeStatus } from "../entitlements";
import { isPaidPlanId } from "../types";
import {
  awaitsFirstPayment,
  hasSamePeriod,
  hasPaidSinceTrial,
  readStoredPeriod,
  type SubscriptionRow,
} from "./billingPeriod";
import { oneTimePaymentsAvailable } from "./oneTimeCheckout";
import { retrieveSubscription } from "./openSubscriptions";
import { readStoredPlanId, resolvePlanStanding } from "./planStanding";
import { getStripeConfig } from "./stripeClient";
import {
  buildWorkspaceSubscriptionPayload,
  readWorkspaceSubscription,
  saveFirstPayment,
  saveWorkspaceSubscriptionIfUnchanged,
} from "./subscriptionSync";

// A workspace's plan, subscription and paid period, for the extension host
// (`billing.workspaceBilling`). Nothing here grants anything: the paid-feature
// decision stays `workspace_has_feature` (src/server/workspaceFeature.ts).
// The caller checks who may read it.

/** The caller waits for each answer, so a slow Stripe is given up on early. */
const PERIOD_REQUEST: Stripe.RequestOptions = {
  timeout: 3_000,
  maxNetworkRetries: 0,
};

/** The stored period is known and not over. */
const isPeriodRunning = (row: SubscriptionRow, now: Date): boolean => {
  const period = readStoredPeriod(row);
  return period !== null && period.end > now.getTime();
};

/** An active paid plan whose period Stripe knows. */
const hasPeriodAtStripe = (row: SubscriptionRow): boolean =>
  usesBillingPeriodDates() &&
  row.provider === "stripe" &&
  Boolean(row.provider_subscription_id) &&
  row.status === "active" &&
  isPaidPlanId(readStoredPlanId(row));

type KnownPeriod = {
  row: SubscriptionRow;
  /** `stopped`: Stripe says that the plan is not active any more. */
  state: ExtensionPeriodState | "stopped";
};

/**
 * Reads the period from Stripe and saves it. A renewed plan is `active` from
 * the first second of its new period; the invoice follows about an hour
 * later, and a payment that fails makes the plan overdue. So the status
 * decides, not the invoice. When Stripe says that the plan is not active any
 * more, the row stays as it is: the message about that change is what ends the
 * plan everywhere. The answer to the add-on already says `late`. Requests at the same moment each ask;
 * the first answer is saved and the others find it.
 */
const askStripeForPeriod = async (
  row: SubscriptionRow,
  now: Date,
): Promise<KnownPeriod> => {
  const { workspace_id: workspaceId, provider_subscription_id: id } = row;
  const unknown: KnownPeriod = { row, state: "unknown" };
  if (!id) return unknown;
  try {
    const { stripe, mode } = getStripeConfig();
    const subscription = await retrieveSubscription(stripe, id, PERIOD_REQUEST);
    if (subscription?.status !== "active") {
      console.warn("[billing] Stripe has no active subscription to read", {
        workspaceId,
        status: subscription?.status ?? "missing",
      });
      return { row, state: "stopped" };
    }

    const next = buildWorkspaceSubscriptionPayload(
      workspaceId,
      subscription,
      mode,
    );
    // Stripe itself can need a moment to begin the new period.
    if (!readStoredPeriod(next) || hasSamePeriod(next, row)) return unknown;
    // A message that was saved meanwhile is newer than this answer.
    const saved =
      (await saveWorkspaceSubscriptionIfUnchanged(next, row)) ??
      (await readWorkspaceSubscription(workspaceId));
    return saved && isPeriodRunning(saved, now)
      ? { row: saved, state: "current" }
      : { row: saved ?? row, state: "unknown" };
  } catch (error) {
    console.error("[billing] could not read the billing period from Stripe", {
      workspaceId,
      error,
    });
    return unknown;
  }
};

const readPeriod = async (
  row: SubscriptionRow,
  now: Date,
  askStripe: boolean,
): Promise<KnownPeriod> => {
  if (isPeriodRunning(row, now)) return { row, state: "current" };
  if (!hasPeriodAtStripe(row)) return { row, state: "none" };
  return askStripe ? askStripeForPeriod(row, now) : { row, state: "unknown" };
};

/**
 * Asks Stripe for the first payment after a trial and remembers it. Without an
 * answer it is not known, so the workspace goes on waiting for it.
 */
const askStripeForFirstPayment = async (
  row: SubscriptionRow,
  now: Date,
): Promise<SubscriptionRow> => {
  const { provider_subscription_id: id, trial_ends_at: trialEndsAt } = row;
  if (!id || !trialEndsAt) return row;
  try {
    const { stripe } = getStripeConfig();
    if (!(await hasPaidSinceTrial(stripe, id, trialEndsAt, PERIOD_REQUEST))) {
      return row;
    }
    const firstPaymentAt = now.toISOString();
    await saveFirstPayment(row, firstPaymentAt);
    return { ...row, first_payment_at: firstPaymentAt };
  } catch (error) {
    console.error("[billing] could not read the first payment from Stripe", {
      workspaceId: row.workspace_id,
      error,
    });
    return row;
  }
};

const describeBilling = (
  workspaceId: string,
  row: SubscriptionRow | null,
  state: KnownPeriod["state"],
  now: Date,
): ExtensionWorkspaceBilling => {
  const planId = readStoredPlanId(row);
  const billingInterval = row?.billing_interval === "year" ? "year" : "month";
  const standing = state === "stopped" ? "late" : resolvePlanStanding(row, now);
  // The dates of a trial, or of a plan that is over, are no paid period.
  const firstPaymentDue =
    row !== null && standing === "active" && awaitsFirstPayment(row, now);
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
    periodState: standing === "active" && state !== "stopped" ? state : "none",
    monthlyPriceCents: isPaidPlanId(planId)
      ? getMonthlyPriceCents(planId, billingInterval)
      : null,
    firstPaymentDue,
    canPurchase:
      standing === "active" && !firstPaymentDue && oneTimePaymentsAvailable(),
  };
};

/**
 * The workspace's billing status, or null when it could not be read. A
 * workspace without a subscription row is on `free` with status `none`.
 *
 * When the stored period is over or missing although the plan is active, it is
 * read from Stripe first, on every call until Stripe has answered. That can
 * take some seconds, so do not call this while a page renders. The first
 * payment after a trial is asked for in the same way, until it is there. With
 * `askStripe: false` nothing but the database is read. Without an answer the
 * period is `unknown` and the plan keeps its access. When Stripe says that the
 * plan is not active any more, it is `late` until the message about it arrives.
 */
export const readWorkspaceBillingStatus = async (
  workspaceId: string,
  now: Date = new Date(),
  { askStripe = true }: { askStripe?: boolean } = {},
): Promise<ExtensionWorkspaceBilling | null> => {
  try {
    const stored = await readWorkspaceSubscription(workspaceId);
    if (!stored) return describeBilling(workspaceId, null, "none", now);
    const { row, state } = await readPeriod(stored, now, askStripe);
    // Not when Stripe has just failed, or said that the plan does not run.
    const asksForPayment =
      askStripe &&
      (state === "current" || state === "none") &&
      awaitsFirstPayment(row, now);
    return describeBilling(
      workspaceId,
      asksForPayment ? await askStripeForFirstPayment(row, now) : row,
      state,
      now,
    );
  } catch (error) {
    console.error("[billing] workspace subscription read failed", {
      workspaceId,
      error,
    });
    return null;
  }
};
