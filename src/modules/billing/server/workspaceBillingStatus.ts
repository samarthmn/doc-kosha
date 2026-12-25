import "server-only";

import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Tables } from "@/types/generated/supabase";
import { mapWorkspaceSubscriptionRow } from "../subscriptionMapper";
import {
  PLAN_IDS,
  type BillingInterval,
  type PlanId,
  type SubscriptionStatus,
} from "../types";

// A workspace's plan and subscription, read-only (Pre-AI, item 6: the host's
// `billing.workspaceBilling`). Nothing here grants anything: the paid-feature
// decision stays `workspace_has_feature` (src/server/workspaceFeature.ts).
// The caller checks who may read it.

export type WorkspaceBillingStatus = {
  workspaceId: string;
  /** The subscription's plan, even when it no longer gives access; `free` without one. */
  planId: PlanId;
  billingInterval: BillingInterval;
  status: SubscriptionStatus;
  /**
   * Active and inside its period: the same rule as the paid-only check in
   * `workspace_has_feature` (a period without an end counts as current).
   * A trial is never paid.
   */
  paidActive: boolean;
  /** A trial that has not ended yet. */
  trialActive: boolean;
  trialEndsAt: string | null;
  currentPeriodEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
};

const isPlanId = (value: string): value is PlanId =>
  (PLAN_IDS as readonly string[]).includes(value);

const isLater = (value: string | null, now: Date): boolean => {
  if (!value) return false;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time > now.getTime();
};

/**
 * The workspace's billing status, or null when it could not be read. A
 * workspace without a subscription row is on `free` with status `none`.
 */
export const readWorkspaceBillingStatus = async (
  workspaceId: string,
  now: Date = new Date(),
): Promise<WorkspaceBillingStatus | null> => {
  try {
    const supabase = createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("workspace_subscriptions")
      .select("*")
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (error) {
      console.error("[billing] workspace subscription read failed", {
        workspaceId,
        error,
      });
      return null;
    }
    const subscription = mapWorkspaceSubscriptionRow(
      (data as Tables<"workspace_subscriptions"> | null) ?? null,
    );
    if (!subscription) {
      return {
        workspaceId,
        planId: "free",
        billingInterval: "month",
        status: "none",
        paidActive: false,
        trialActive: false,
        trialEndsAt: null,
        currentPeriodEndsAt: null,
        cancelAtPeriodEnd: false,
      };
    }
    const knownPlan = isPlanId(subscription.planId);
    const planId: PlanId = knownPlan ? subscription.planId : "free";
    const paidActive =
      knownPlan &&
      planId !== "free" &&
      subscription.status === "active" &&
      (!subscription.currentPeriodEndsAt ||
        isLater(subscription.currentPeriodEndsAt, now));
    const trialActive =
      knownPlan &&
      subscription.status === "trialing" &&
      isLater(subscription.trialEndsAt ?? null, now);
    return {
      workspaceId,
      planId,
      billingInterval:
        subscription.billingInterval === "year" ? "year" : "month",
      status: subscription.status,
      paidActive,
      trialActive,
      trialEndsAt: subscription.trialEndsAt ?? null,
      currentPeriodEndsAt: subscription.currentPeriodEndsAt ?? null,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd === true,
    };
  } catch (error) {
    console.error("[billing] workspace subscription read failed", {
      workspaceId,
      error,
    });
    return null;
  }
};
