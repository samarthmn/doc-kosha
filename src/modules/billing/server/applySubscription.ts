import type Stripe from "stripe";

import type { StripeMode } from "../stripePriceIds";
import { readPeriodPayment, type SubscriptionRow } from "./billingPeriod";
import { isLiveSubscription, retrieveSubscription } from "./openSubscriptions";
import {
  buildWorkspaceSubscriptionPayload,
  readWorkspaceSubscription,
  saveWorkspaceSubscriptionIfUnchanged,
} from "./subscriptionSync";

type BillingPeriod = {
  current_period_start?: number;
  current_period_end?: number;
};

const MAX_ATTEMPTS = 5;

/**
 * The reported subscription as Stripe has it now. Messages can arrive late or
 * twice, so what they say about the subscription may be out of date.
 */
const loadCurrentSubscription = async (
  stripe: Stripe,
  reported: Stripe.Subscription,
): Promise<Stripe.Subscription> => {
  const current = await retrieveSubscription(stripe, reported.id);
  if (!current) return { ...reported, status: "canceled" };

  // The webhook endpoint's API version decides whether an event names the
  // billing period on the subscription. The version the SDK uses names it on
  // the item only, so a period the event has is read from there.
  const reportedPeriod = reported as BillingPeriod;
  if (
    (current as BillingPeriod).current_period_end !== undefined ||
    reportedPeriod.current_period_end === undefined
  ) {
    return current;
  }
  const itemPeriod = current.items.data[0] as BillingPeriod | undefined;
  return Object.assign({}, current, {
    current_period_start:
      itemPeriod?.current_period_start ?? reportedPeriod.current_period_start,
    current_period_end:
      itemPeriod?.current_period_end ?? reportedPeriod.current_period_end,
  });
};

/**
 * Whether the workspace follows this subscription: it is the stored one, or a
 * live one (a purchase arrives with a new id) that no newer live subscription
 * has already replaced.
 */
const isWorkspaceSubscription = async (
  stripe: Stripe,
  subscription: Stripe.Subscription,
  storedSubscriptionId: string | null,
): Promise<boolean> => {
  if (subscription.id === storedSubscriptionId) return true;
  if (!isLiveSubscription(subscription)) return false;
  if (!storedSubscriptionId) return true;

  const stored = await retrieveSubscription(stripe, storedSubscriptionId);
  return (
    !stored ||
    !isLiveSubscription(stored) ||
    subscription.created > stored.created
  );
};

type AppliedSubscription = {
  applied: boolean;
  /** The stored row before this call. */
  previous: SubscriptionRow | null;
  /** The stored row now. */
  saved: SubscriptionRow | null;
};

/**
 * Saves a subscription Stripe reported, when it is the workspace's own. A
 * message about any other subscription changes nothing, and repeating one is
 * harmless. Stripe is asked after the row was read, and if the row changes
 * while a message is handled, the decision is made again from the new row. So
 * a late message never replaces a newer plan or period.
 */
export const applyReportedSubscription = async (args: {
  stripe: Stripe;
  mode: StripeMode;
  workspaceId: string;
  subscription: Stripe.Subscription;
}): Promise<AppliedSubscription> => {
  const { stripe, mode, workspaceId, subscription } = args;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const previous = await readWorkspaceSubscription(workspaceId);
    const current = await loadCurrentSubscription(stripe, subscription);
    if (
      !(await isWorkspaceSubscription(
        stripe,
        current,
        previous?.provider_subscription_id ?? null,
      ))
    ) {
      return { applied: false, previous, saved: previous };
    }

    const payload = buildWorkspaceSubscriptionPayload(
      workspaceId,
      current,
      mode,
    );
    const saved = await saveWorkspaceSubscriptionIfUnchanged(
      { ...payload, ...(await readPeriodPayment(stripe, payload, previous)) },
      previous,
    );
    if (saved) return { applied: true, previous, saved };
  }
  throw new Error("The workspace subscription kept changing while saving");
};
