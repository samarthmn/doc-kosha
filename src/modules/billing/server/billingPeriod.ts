import type Stripe from "stripe";

import { usesBillingPeriodDates } from "@/lib/changedPathSwitches";
import type { Tables, TablesInsert } from "@/types/generated/supabase";

// The paid period of a Stripe subscription: where its dates are, and whether
// the first one after a trial is paid.

/** Added by 20261227100100_subscription_periods.sql. */
type PeriodColumns = {
  /** The dates come from the subscription item; earlier versions had none. */
  period_from_item?: boolean;
  /** When the first period after the trial was known to be paid. */
  first_payment_at?: string | null;
};

export type SubscriptionRow = Tables<"workspace_subscriptions"> & PeriodColumns;
export type SubscriptionPayload = TablesInsert<"workspace_subscriptions"> &
  PeriodColumns;

/** Unix seconds, as Stripe has them. */
type StripePeriod = { start: number; end: number };

type PeriodFields = {
  current_period_start?: number | null;
  current_period_end?: number | null;
};

/** The period on the subscription item, where current API versions name it. */
export const readItemPeriod = (
  subscription: Stripe.Subscription,
): StripePeriod | null => {
  const item = subscription.items.data[0] as PeriodFields | undefined;
  const start = item?.current_period_start;
  const end = item?.current_period_end;
  return start && end && end > start ? { start, end } : null;
};

/**
 * The period on the subscription itself, where API versions before March 2025
 * name it. Undefined in answers to the version this app asks for.
 */
export const readSubscriptionPeriod = (
  subscription: Stripe.Subscription,
): { start: number | null; end: number | null } => {
  const fields = subscription as PeriodFields;
  return {
    start: fields.current_period_start ?? null,
    end: fields.current_period_end ?? null,
  };
};

const toTime = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

/** The same moment, however the two are written. */
const isSameMoment = (
  a: string | null | undefined,
  b: string | null | undefined,
): boolean => toTime(a) === toTime(b);

type StoredPeriodSource = Pick<
  SubscriptionPayload,
  "current_period_started_at" | "current_period_ends_at"
>;

/** The stored period in milliseconds, or null when it is not fully known. */
export const readStoredPeriod = (
  row: StoredPeriodSource,
): { start: number; end: number } | null => {
  const start = toTime(row.current_period_started_at);
  const end = toTime(row.current_period_ends_at);
  return start !== null && end !== null && end > start ? { start, end } : null;
};

export const hasSamePeriod = (
  a: StoredPeriodSource,
  b: StoredPeriodSource,
): boolean =>
  isSameMoment(a.current_period_started_at, b.current_period_started_at) &&
  isSameMoment(a.current_period_ends_at, b.current_period_ends_at);

const DAY_SECONDS = 24 * 60 * 60;
/** Shorter than every month: a period that starts later is a renewal. */
const FIRST_PERIOD_STARTS_WITHIN_MS = 27 * DAY_SECONDS * 1000;
/** Stripe may write the dates of one change a moment apart. */
const SAME_MOMENT_SECONDS = 60;

/**
 * Whether this is the first period after a trial and its payment is not known.
 * Stripe calls the plan `active` as soon as the trial ends, and asks for the
 * money about an hour later, also when there is no card. A renewal needs no
 * such check: the customer has paid before. Without a stored period, as with
 * BILLING_PERIOD_DATES=off, the time since the trial decides.
 */
export const awaitsFirstPayment = (
  row: SubscriptionRow,
  now: Date,
): boolean => {
  const trialEnd = toTime(row.trial_ends_at);
  if (
    trialEnd === null ||
    row.status !== "active" ||
    row.provider !== "stripe" ||
    !row.provider_subscription_id
  ) {
    return false;
  }
  const paidAt = toTime(row.first_payment_at);
  if (paidAt !== null && paidAt >= trialEnd) return false;
  const start = readStoredPeriod(row)?.start ?? now.getTime();
  return start < trialEnd + FIRST_PERIOD_STARTS_WITHIN_MS;
};

/**
 * The least Stripe charges, in US cents, like all prices of the app. It marks an
 * invoice with less due as paid, collects nothing and adds it to the next one.
 */
const LEAST_CHARGE_CENTS = 50;

/**
 * Whether a paid invoice is the first payment after the trial:
 * - Enough was due to be charged: yes, whatever the invoice is for.
 * - Less was due, and it is the regular invoice of the first period: yes. A
 *   discount made it free, or the customer's own credit covers it.
 * - Less was due on any other invoice, such as one for a change of plan: no.
 *   Stripe gives credit for a period also when nobody has paid it yet, and that
 *   credit can cover a change, but never the regular invoice, which is larger.
 */
const isFirstPayment = (invoice: Stripe.Invoice, trialEnd: number): boolean =>
  invoice.amount_due >= LEAST_CHARGE_CENTS ||
  (invoice.billing_reason === "subscription_cycle" &&
    (invoice.lines?.data ?? []).some(
      (line) => Math.abs(line.period.start - trialEnd) <= SAME_MOMENT_SECONDS,
    ));

/** Asks Stripe for the first payment since the end of the trial. */
export const hasPaidSinceTrial = async (
  stripe: Stripe,
  subscriptionId: string,
  trialEndsAt: string,
  options: Stripe.RequestOptions,
): Promise<boolean> => {
  const trialEnd = new Date(trialEndsAt).getTime() / 1000;
  const invoices = await stripe.invoices.list(
    {
      subscription: subscriptionId,
      status: "paid",
      // Without the invoice of the trial itself.
      created: { gte: Math.floor(trialEnd) - SAME_MOMENT_SECONDS },
      limit: 100,
    },
    options,
  );
  return invoices.data.some(
    (invoice) => invoice.status === "paid" && isFirstPayment(invoice, trialEnd),
  );
};

/**
 * The subscription an invoice belongs to. API versions since March 2025 name
 * it under `parent`, older ones on the invoice.
 */
export const readInvoiceSubscriptionId = (
  invoice: Stripe.Invoice,
): string | null => {
  const reference =
    (
      invoice as Stripe.Invoice & {
        subscription?: string | { id: string } | null;
      }
    ).subscription ??
    (usesBillingPeriodDates()
      ? invoice.parent?.subscription_details?.subscription
      : null);
  if (!reference) return null;
  return typeof reference === "string" ? reference : reference.id;
};
