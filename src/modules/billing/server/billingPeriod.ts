import type Stripe from "stripe";

import { usesBillingPeriodDates } from "@/lib/changedPathSwitches";
import type { Tables, TablesInsert } from "@/types/generated/supabase";

// The paid period of a Stripe subscription: where its dates are.

/** Added by 20261227100100_subscription_periods.sql. */
type PeriodColumns = {
  /** The dates come from the subscription item; earlier versions had none. */
  period_from_item?: boolean;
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
