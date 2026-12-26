import { serverEnv } from "@/lib/env";

/**
 * How a switch value is read, and the off switches of the billing and member
 * access paths. The other switches are in `featureSwitches.ts`. These have a
 * file of their own because that one carries the "server-only" marker, which
 * throws in unit tests that load the billing modules. `serverEnv` refuses to
 * be read in a browser, so they are still for the server only.
 */

/** The value when it is a known one; otherwise the default. */
export const pickMode = <T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T => {
  const normalized = value?.trim().toLowerCase();
  return normalized && (allowed as readonly string[]).includes(normalized)
    ? (normalized as T)
    : fallback;
};

export const BILLING_PERIOD_DATES_MODES = ["on", "off"] as const;
export type BillingPeriodDatesMode =
  (typeof BILLING_PERIOD_DATES_MODES)[number];
export const DEFAULT_BILLING_PERIOD_DATES_MODE: BillingPeriodDatesMode = "on";

export const MEMBER_ACCESS_WRITES_MODES = ["session", "service"] as const;
export type MemberAccessWritesMode =
  (typeof MEMBER_ACCESS_WRITES_MODES)[number];
export const DEFAULT_MEMBER_ACCESS_WRITES_MODE: MemberAccessWritesMode =
  "session";

/**
 * `BILLING_PERIOD_DATES`: `on` (default) reads the billing period of each paid
 * subscription, stores it and asks whether it is paid; `off` keeps the previous
 * handling. Dates that are already stored count on both, until the next
 * message about the subscription empties them.
 */
export const billingPeriodDatesMode = (): BillingPeriodDatesMode =>
  pickMode(
    serverEnv.BILLING_PERIOD_DATES,
    BILLING_PERIOD_DATES_MODES,
    DEFAULT_BILLING_PERIOD_DATES_MODE,
  );

export const usesBillingPeriodDates = (): boolean =>
  billingPeriodDatesMode() === "on";

/**
 * `MEMBER_ACCESS_WRITES`: `session` (default) changes who may open a room in
 * the owner's own session, so row-level security checks the change and the
 * audit log names the owner; `service` is the previous way, with the service
 * role. The routes check the owner on both ways.
 */
export const memberAccessWritesMode = (): MemberAccessWritesMode =>
  pickMode(
    serverEnv.MEMBER_ACCESS_WRITES,
    MEMBER_ACCESS_WRITES_MODES,
    DEFAULT_MEMBER_ACCESS_WRITES_MODE,
  );

export const usesSessionForMemberAccessWrites = (): boolean =>
  memberAccessWritesMode() === "session";
