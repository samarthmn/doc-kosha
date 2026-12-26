import type { ExtensionHookPayloads } from "@dockosha/extension-api";
import { after } from "next/server";

import { normalizeStatus } from "../entitlements";
import {
  hasSamePeriod,
  isStoredPeriodPaid,
  type SubscriptionRow,
} from "./billingPeriod";
import { readStoredPlanId, resolvePlanStanding } from "./planStanding";

const isUnchanged = (
  previous: SubscriptionRow,
  saved: SubscriptionRow,
): boolean =>
  previous.plan_id === saved.plan_id &&
  previous.billing_interval === saved.billing_interval &&
  previous.status === saved.status &&
  previous.provider_subscription_id === saved.provider_subscription_id &&
  hasSamePeriod(previous, saved) &&
  isStoredPeriodPaid(previous) === isStoredPeriodPaid(saved);

/** Next's `after` throws outside a request (scripts and tests). */
const runAfterResponse = (task: () => Promise<void>): void => {
  try {
    after(task);
  } catch {
    void task();
  }
};

/**
 * Tells the add-on, after the response, that a workspace's plan, status or
 * period changed. Call it with the row before and after every save. A save
 * that changed none of them tells nothing. Never throws.
 */
export const announceSubscriptionChange = (
  previous: SubscriptionRow | null,
  saved: SubscriptionRow,
): void => {
  if (previous && isUnchanged(previous, saved)) return;

  const payload: ExtensionHookPayloads["subscription.changed"] = {
    workspaceId: saved.workspace_id,
    planId: readStoredPlanId(saved),
    status: normalizeStatus(saved.status),
    standing: resolvePlanStanding(saved),
    previousPlanId: previous ? readStoredPlanId(previous) : null,
    previousStatus: previous ? normalizeStatus(previous.status) : null,
    currentPeriodEndsAt: saved.current_period_ends_at,
  };
  runAfterResponse(async () => {
    try {
      // Loaded here because the extension host itself uses this module.
      const { runExtensionHook } = await import("@/extensions/server");
      await runExtensionHook("subscription.changed", payload);
    } catch (error) {
      console.error("[billing] could not announce a subscription change", {
        workspaceId: payload.workspaceId,
        error,
      });
    }
  });
};
