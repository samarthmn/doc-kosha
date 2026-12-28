import Stripe from "stripe";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { serverEnv } from "@/lib/env";
import { getStripeConfig } from "@/modules/billing/server/stripeClient";
import { findStripeCustomerByEmail } from "@/modules/billing/server/subscriptionSync";
import { DOCKOSHA_METADATA_KEYS } from "@/modules/billing/server/trialEligibility";
import { runWorkspaceCleanupNow } from "@/modules/settings/server/workspaceCleanup";

/**
 * How long a request goes on removing files. The clean-up job does the rest.
 * One step may run 20 s past it.
 */
const CLEANUP_BUDGET_MS = 40_000;

type StripeErrorLike = {
  code?: string;
  message?: string;
};

const isStripeResourceMissingError = (err: unknown): err is StripeErrorLike => {
  if (typeof err !== "object" || err === null) return false;
  if (!("code" in err)) return false;
  return (err as { code?: unknown }).code === "resource_missing";
};

const cancelSubscriptionWithStrategy = async (
  stripe: Stripe,
  subscription: Stripe.Subscription,
  immediate: boolean = false,
): Promise<void> => {
  if (subscription.status === "canceled") {
    return;
  }

  // For account deletion (immediate=true), always cancel right away.
  // For workspace-only deletion, allow trialing subs to expire at period end.
  if (subscription.status === "trialing" && !immediate) {
    await stripe.subscriptions.update(subscription.id, {
      cancel_at_period_end: true,
    });
    console.info(
      "[workspace-delete] Set trialing subscription to cancel at period end",
      subscription.id,
    );
    return;
  }

  await stripe.subscriptions.cancel(subscription.id, {
    invoice_now: false,
    prorate: false,
  });
  console.info(
    "[workspace-delete] Canceled subscription immediately",
    subscription.id,
  );
};

export class WorkspaceDeletionError extends Error {
  status: number;

  constructor(message: string, status: number = 500) {
    super(message);
    this.name = "WorkspaceDeletionError";
    this.status = status;
  }
}

type DeleteWorkspaceByIdParams = {
  workspaceId: string;
  /** The signed-in owner. The database refuses anybody else. */
  userId: string;
  userEmail: string | null;
  admin?: ReturnType<typeof createSupabaseServiceClient>;
  /**
   * When true, the deletion is part of a full account removal:
   * - trialing subscriptions are canceled immediately (not deferred to period end)
   * - the Stripe customer record is deleted rather than just tagged
   */
  isAccountDeletion?: boolean;
};

type DeleteWorkspaceByIdResult = {
  workspaceId: string;
  /** Files removed before the answer. A large workspace may have more left. */
  objectsDeleted: number;
};

// Newer than the generated database types.
type DeletionClient = {
  rpc: (
    fn: "delete_workspace_with_cleanup",
    args: { p_workspace_id: string; p_user_id: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

/**
 * Ends the plan, deletes the rows, then removes the files. The rows and the
 * clean-up job for the files are one database step: when it fails, every file
 * is still there and the owner can try again.
 */
export const deleteWorkspaceById = async (
  params: DeleteWorkspaceByIdParams,
): Promise<DeleteWorkspaceByIdResult> => {
  const { workspaceId, userId, userEmail, isAccountDeletion = false } = params;
  const admin = params.admin ?? createSupabaseServiceClient();

  const { data: subscription } = await admin
    .from("workspace_subscriptions")
    .select("provider, provider_subscription_id, provider_customer_id")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  const stripeSecretKey = serverEnv.STRIPE_SECRET_KEY;
  const hasStripeSubscription =
    subscription?.provider === "stripe" &&
    (subscription.provider_subscription_id ||
      subscription.provider_customer_id);
  const shouldTryEmailFallback =
    stripeSecretKey && userEmail && !hasStripeSubscription;

  if (hasStripeSubscription || shouldTryEmailFallback) {
    if (!stripeSecretKey) {
      console.error(
        "[workspace-delete] Cannot delete workspace with Stripe subscription when Stripe is not configured",
        { workspaceId },
      );
      throw new WorkspaceDeletionError(
        "Cannot delete workspace with active billing. Please contact support.",
      );
    }

    try {
      const { stripe } = getStripeConfig();
      const canceledSubscriptionIds: string[] = [];
      let customerId = subscription?.provider_customer_id ?? null;

      if (subscription?.provider_subscription_id) {
        try {
          const sub = await stripe.subscriptions.retrieve(
            subscription.provider_subscription_id,
          );
          await cancelSubscriptionWithStrategy(stripe, sub, isAccountDeletion);
          canceledSubscriptionIds.push(subscription.provider_subscription_id);
        } catch (err) {
          if (isStripeResourceMissingError(err)) {
            console.warn(
              "[workspace-delete] Stripe subscription not found; attempting customer fallback",
              {
                workspaceId,
                subscriptionId: subscription.provider_subscription_id,
              },
            );
          } else {
            throw err;
          }
        }
      }

      if (!customerId && userEmail) {
        const customerByEmail = await findStripeCustomerByEmail(
          stripe,
          userEmail,
        );
        if (customerByEmail) {
          customerId = customerByEmail.id;
          console.info(
            "[workspace-delete] Found Stripe customer by email fallback",
            {
              customerId,
            },
          );
        }
      }

      if (canceledSubscriptionIds.length === 0 && customerId) {
        try {
          const listed = await stripe.subscriptions.list({
            customer: customerId,
            status: "all",
            limit: 100,
          });

          const matching = (listed.data ?? []).filter(
            (sub) => sub.metadata?.workspace_id === workspaceId,
          );

          for (const sub of matching) {
            if (sub.status === "canceled") continue;
            try {
              await cancelSubscriptionWithStrategy(
                stripe,
                sub,
                isAccountDeletion,
              );
              canceledSubscriptionIds.push(sub.id);
            } catch (err) {
              if (isStripeResourceMissingError(err)) {
                console.warn(
                  "[workspace-delete] Stripe subscription missing during fallback cancel; continuing",
                  { workspaceId, subscriptionId: sub.id },
                );
              } else {
                throw err;
              }
            }
          }
        } catch (err) {
          if (isStripeResourceMissingError(err)) {
            console.warn(
              "[workspace-delete] Stripe customer not found during fallback; continuing",
              { workspaceId, customerId },
            );
          } else {
            throw err;
          }
        }
      }

      if (customerId) {
        if (isAccountDeletion) {
          // For full account deletion, hard-delete the Stripe customer so no
          // further charges or dunning emails can occur.
          try {
            await stripe.customers.del(customerId);
            console.info(
              "[workspace-delete] Deleted Stripe customer for account deletion",
              customerId,
            );
          } catch (err) {
            if (isStripeResourceMissingError(err)) {
              console.warn(
                "[workspace-delete] Stripe customer not found; skipping deletion",
                { workspaceId, customerId },
              );
            } else {
              console.warn(
                "[workspace-delete] Failed to delete Stripe customer; continuing",
                err,
              );
            }
          }
        } else {
          try {
            await stripe.customers.update(customerId, {
              metadata: {
                [DOCKOSHA_METADATA_KEYS.STATUS]: "workspace_deleted",
                dockosha_deleted_at: new Date().toISOString(),
                dockosha_workspace_id: workspaceId,
              },
            });
            console.info(
              "[workspace-delete] Updated Stripe customer metadata",
              customerId,
            );
          } catch (err) {
            if (isStripeResourceMissingError(err)) {
              console.warn(
                "[workspace-delete] Stripe customer not found; skipping metadata update",
                { workspaceId, customerId },
              );
            } else {
              console.warn(
                "[workspace-delete] Failed to update Stripe customer metadata; continuing",
                err,
              );
            }
          }
        }
      }

      if (
        canceledSubscriptionIds.length === 0 &&
        subscription?.provider_subscription_id
      ) {
        console.warn(
          "[workspace-delete] No Stripe subscription canceled for workspace; proceeding with deletion",
          {
            workspaceId,
            subscriptionId: subscription.provider_subscription_id,
            customerId: customerId ?? null,
          },
        );
      }
    } catch (stripeError) {
      console.error(
        "[workspace-delete] Failed to cancel Stripe subscription",
        stripeError,
      );
      throw new WorkspaceDeletionError("Failed to cancel billing subscription");
    }
  }

  const { data: cleanupJobId, error: deleteError } = await (
    admin as unknown as DeletionClient
  ).rpc("delete_workspace_with_cleanup", {
    p_workspace_id: workspaceId,
    p_user_id: userId,
  });
  if (deleteError) {
    console.error(
      "[workspace-delete] Failed to delete workspace rows",
      { workspaceId },
      deleteError,
    );
    throw new WorkspaceDeletionError(
      "Failed to delete workspace. Please try again.",
    );
  }

  // The workspace is gone. A clean-up that fails now is repeated by its job,
  // so it never turns a finished deletion into an error.
  let objectsDeleted = 0;
  if (typeof cleanupJobId === "string") {
    try {
      const cleanup = await runWorkspaceCleanupNow(
        cleanupJobId,
        CLEANUP_BUDGET_MS,
      );
      objectsDeleted = cleanup.objectsDeleted;
      if (!cleanup.finished) {
        console.warn("[workspace-delete] Files are removed later", {
          workspaceId,
          cleanupJobId,
        });
      }
    } catch (error) {
      console.error("[workspace-delete] Clean-up did not start", {
        workspaceId,
        cleanupJobId,
        error,
      });
    }
  }

  console.info(
    "[workspace-delete] Successfully deleted workspace",
    workspaceId,
  );
  return { workspaceId, objectsDeleted };
};
