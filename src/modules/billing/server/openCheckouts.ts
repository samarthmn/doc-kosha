import Stripe from "stripe";

// A customer has at most one plan checkout page that can be paid, so two
// browser tabs cannot buy two subscriptions. One-time payment pages are
// separate purchases and are left alone.

const listOpenPlanCheckouts = async (
  stripe: Stripe,
  customerId: string,
): Promise<Stripe.Checkout.Session[]> => {
  const sessions = await stripe.checkout.sessions.list({
    customer: customerId,
    status: "open",
    limit: 100,
  });
  return sessions.data.filter((session) => session.mode === "subscription");
};

/** False when the page was paid before it could be closed. */
const closeCheckout = async (
  stripe: Stripe,
  sessionId: string,
): Promise<boolean> => {
  try {
    await stripe.checkout.sessions.expire(sessionId);
    return true;
  } catch (err) {
    // Stripe refuses to expire a page that is no longer open.
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.status === "complete") return false;
    if (session.status === "expired") return true;
    throw err;
  }
};

/**
 * Closes the customer's earlier plan checkout pages. Call it before looking
 * for existing subscriptions: a page paid in the meantime then shows up there.
 */
export const closeOpenPlanCheckouts = async (
  stripe: Stripe,
  customerId: string,
): Promise<void> => {
  for (const session of await listOpenPlanCheckouts(stripe, customerId)) {
    await closeCheckout(stripe, session.id);
  }
};

const isNewer = (
  a: Stripe.Checkout.Session,
  b: Stripe.Checkout.Session,
): boolean => (a.created === b.created ? a.id > b.id : a.created > b.created);

/**
 * Settles checkouts that started at the same moment: the newest page stays
 * and the others are closed. False when `session` is not the one that stays;
 * its address must then not be given to the browser.
 */
export const keepOnlyNewestPlanCheckout = async (
  stripe: Stripe,
  customerId: string,
  session: Stripe.Checkout.Session,
): Promise<boolean> => {
  const others = (await listOpenPlanCheckouts(stripe, customerId)).filter(
    (other) => other.id !== session.id,
  );
  let stays = !others.some((other) => isNewer(other, session));
  if (stays) {
    for (const other of others) {
      if (!(await closeCheckout(stripe, other.id))) stays = false;
    }
  }
  if (!stays) await closeCheckout(stripe, session.id);
  return stays;
};
