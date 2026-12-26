/**
 * The answer to a plan choice while the workspace's subscription still has an
 * open payment. The owner settles that payment in the billing portal; the
 * plan picker offers the portal when it sees this code.
 */
export const SUBSCRIPTION_PAYMENT_OVERDUE_CODE = "SUBSCRIPTION_PAYMENT_OVERDUE";

export const SUBSCRIPTION_PAYMENT_OVERDUE_MESSAGE =
  "Your last payment did not go through. Pay the open invoice or update your card to continue with your subscription.";
