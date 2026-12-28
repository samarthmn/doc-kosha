import Stripe from "stripe";

/** Active or trialing: the subscription gives access now. */
export const isLiveSubscription = (
  subscription: Pick<Stripe.Subscription, "status">,
): boolean =>
  subscription.status === "active" || subscription.status === "trialing";

/** Ended for good: Stripe never charges for it again. */
const isEndedSubscription = (
  subscription: Pick<Stripe.Subscription, "status">,
): boolean =>
  subscription.status === "canceled" ||
  subscription.status === "incomplete_expired";

const isStripeResourceMissing = (err: unknown): boolean =>
  err instanceof Stripe.errors.StripeInvalidRequestError &&
  err.code === "resource_missing";

/** The subscription as Stripe has it now, or null when Stripe has none. */
export const retrieveSubscription = async (
  stripe: Stripe,
  subscriptionId: string,
  options?: Stripe.RequestOptions,
): Promise<Stripe.Subscription | null> => {
  try {
    return await stripe.subscriptions.retrieve(subscriptionId, {}, options);
  } catch (err) {
    if (isStripeResourceMissing(err)) return null;
    throw err;
  }
};

type SubscriptionOwner = {
  customerId: string | null;
  /** The subscription the workspace uses, whichever customer it is under. */
  storedSubscriptionId: string | null;
};

/**
 * The customer's subscriptions, newest first, and the stored one. A Stripe
 * failure is thrown, never read as "no subscription".
 */
const listSubscriptions = async (
  stripe: Stripe,
  { customerId, storedSubscriptionId }: SubscriptionOwner,
): Promise<Stripe.Subscription[]> => {
  let subscriptions: Stripe.Subscription[] = [];
  if (customerId) {
    try {
      const listed = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
      });
      subscriptions = listed.data;
    } catch (err) {
      if (!isStripeResourceMissing(err)) throw err;
    }
  }
  if (
    storedSubscriptionId &&
    !subscriptions.some((sub) => sub.id === storedSubscriptionId)
  ) {
    const stored = await retrieveSubscription(stripe, storedSubscriptionId);
    if (stored) subscriptions = [...subscriptions, stored];
  }
  return subscriptions;
};

/**
 * What a new checkout has to respect: a live subscription (restore or change
 * it), or one that is neither live nor ended. The latter still has an open
 * payment (`past_due`, `unpaid`, `incomplete`) or waits for a card
 * (`paused`), so the owner settles it instead of buying a second one.
 */
export const findOpenSubscriptions = async (
  stripe: Stripe,
  owner: SubscriptionOwner,
): Promise<{
  live: Stripe.Subscription | null;
  overdue: Stripe.Subscription | null;
}> => {
  const open = (await listSubscriptions(stripe, owner)).filter(
    (sub) => !isEndedSubscription(sub),
  );
  return {
    live: open.find(isLiveSubscription) ?? null,
    overdue: open.find((sub) => !isLiveSubscription(sub)) ?? null,
  };
};

/**
 * Ends the workspace's subscriptions at Stripe now, so none is charged after
 * the workspace moves to Free. One that already ended counts as done. A paid
 * (`active`) one is left alone and reported: the workspace should get its
 * access back instead.
 */
export const endWorkspaceSubscriptions = async (
  stripe: Stripe,
  { workspaceId, ...owner }: SubscriptionOwner & { workspaceId: string },
): Promise<"ended" | "active"> => {
  const open = (await listSubscriptions(stripe, owner)).filter(
    (sub) =>
      !isEndedSubscription(sub) &&
      (sub.id === owner.storedSubscriptionId ||
        sub.metadata?.workspace_id === workspaceId),
  );
  if (open.some((sub) => sub.status === "active")) return "active";

  for (const sub of open) {
    try {
      await stripe.subscriptions.cancel(sub.id, {
        invoice_now: false,
        prorate: false,
      });
    } catch (err) {
      // Stripe answers "missing" for a subscription that ended meanwhile.
      if (!isStripeResourceMissing(err)) throw err;
    }
  }
  return "ended";
};
