import type Stripe from "stripe";

import type {
  Tables,
  TablesInsert,
  TablesUpdate,
} from "@/types/generated/supabase";

// The paid period of a Stripe subscription: where its dates are, and whether
// the invoice of exactly that period is paid.

/** Added by 20261227100100_subscription_periods.sql. */
type PeriodColumns = {
  /** The dates come from the subscription item; earlier versions had none. */
  period_from_item?: boolean;
  /** The last period whose invoice is known to be paid. */
  paid_period_started_at?: string | null;
  paid_period_ends_at?: string | null;
  /** When Stripe was last asked about the current period. */
  period_checked_at?: string | null;
};

export type SubscriptionRow = Tables<"workspace_subscriptions"> & PeriodColumns;
export type SubscriptionPayload = TablesInsert<"workspace_subscriptions"> &
  PeriodColumns;
export type SubscriptionUpdate = TablesUpdate<"workspace_subscriptions"> &
  PeriodColumns;

/**
 * `BILLING_PERIOD_DATES`: `on` (default) stores the period and its payment;
 * `off` keeps the previous handling. Any other value means the default, as
 * for the switches in src/lib/featureSwitches.ts.
 */
export const usesBillingPeriodDates = (): boolean =>
  process.env.BILLING_PERIOD_DATES?.trim().toLowerCase() !== "off";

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
export const isSameMoment = (
  a: string | null | undefined,
  b: string | null | undefined,
): boolean => toTime(a) === toTime(b);

type StoredPeriodSource = Pick<
  SubscriptionPayload,
  | "current_period_started_at"
  | "current_period_ends_at"
  | "paid_period_started_at"
  | "paid_period_ends_at"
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

/** Whether the invoice of the stored period is known to be paid. */
export const isStoredPeriodPaid = (row: StoredPeriodSource): boolean =>
  readStoredPeriod(row) !== null &&
  isSameMoment(row.paid_period_started_at, row.current_period_started_at) &&
  isSameMoment(row.paid_period_ends_at, row.current_period_ends_at);

const DAY_SECONDS = 24 * 60 * 60;
/** Stripe may write the dates of one change a moment apart. */
const SAME_PERIOD_TOLERANCE_SECONDS = 60;

const isClose = (a: number, b: number): boolean =>
  Math.abs(a - b) <= SAME_PERIOD_TOLERANCE_SECONDS;

/**
 * Asks Stripe for the paid invoice of exactly this period: one with a line
 * from its start to its end. An invoice for an upgrade covers the rest of a
 * period, and a credit has a negative amount, so neither counts. A period
 * that costs nothing has an invoice of 0, which Stripe marks as paid. Null
 * when Stripe could not be asked.
 */
const isPeriodInvoicePaid = async (
  stripe: Stripe,
  subscriptionId: string,
  period: StripePeriod,
  options: Stripe.RequestOptions | undefined,
): Promise<boolean | null> => {
  try {
    const invoices = await stripe.invoices.list(
      {
        subscription: subscriptionId,
        status: "paid",
        created: { gte: period.start - DAY_SECONDS },
        limit: 100,
      },
      options,
    );
    return invoices.data.some(
      (invoice) =>
        invoice.status === "paid" &&
        (invoice.lines?.data ?? []).some(
          (line) =>
            line.amount >= 0 &&
            isClose(line.period.start, period.start) &&
            isClose(line.period.end, period.end),
        ),
    );
  } catch (error) {
    console.error("[billing] could not read the invoices of a subscription", {
      subscriptionId,
      error,
    });
    return null;
  }
};

/**
 * The columns that remember whether the period in `payload` is paid, to save
 * together with it. A period that was paid once stays paid, so Stripe is not
 * asked again. When the answer is unknown, the next reader asks at once.
 */
export const readPeriodPayment = async (
  stripe: Stripe,
  payload: SubscriptionPayload,
  previous: SubscriptionRow | null,
  options?: Stripe.RequestOptions,
): Promise<PeriodColumns> => {
  if (!usesBillingPeriodDates()) return {};
  const period = readStoredPeriod(payload);
  const subscriptionId = payload.provider_subscription_id;
  if (payload.status !== "active" || !period || !subscriptionId) {
    return { period_checked_at: null };
  }
  if (
    previous?.provider_subscription_id === subscriptionId &&
    hasSamePeriod(previous, payload) &&
    isStoredPeriodPaid(previous)
  ) {
    return {};
  }

  const paid = await isPeriodInvoicePaid(
    stripe,
    subscriptionId,
    { start: period.start / 1000, end: period.end / 1000 },
    options,
  );
  if (paid === null) return { period_checked_at: null };
  return {
    period_checked_at: new Date().toISOString(),
    ...(paid
      ? {
          paid_period_started_at: payload.current_period_started_at,
          paid_period_ends_at: payload.current_period_ends_at,
        }
      : {}),
  };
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
