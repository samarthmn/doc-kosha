import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { isPaidFeature, type PaidFeature } from "@/modules/billing/features";

// public.workspace_has_feature is newer than the generated Database types, so
// it is called through this narrow shape instead of editing the generated file.
type WorkspaceHasFeatureClient = {
  rpc: (
    fn: "workspace_has_feature",
    args: { ws: string; feature: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Eligibility only: true when the workspace's subscription includes the paid
 * feature (public.workspace_has_feature). For a paid-only feature
 * (plan_features.requires_paid_subscription) only an active subscription
 * inside its current period counts, never a trial; every other feature counts
 * the effective plan, an unexpired trial included. Whether the feature is
 * installed and switched on is not checked here: getFeatureAccess in
 * src/modules/billing/server/featureAccess.ts gives the whole answer.
 * An unknown feature and a missing or malformed workspace id give false; a
 * database error or any thrown error gives null, which is never a yes.
 */
export const readWorkspaceFeature = async (
  workspaceId: string | null | undefined,
  feature: PaidFeature,
): Promise<boolean | null> => {
  if (!workspaceId || !UUID_PATTERN.test(workspaceId)) return false;
  if (!isPaidFeature(feature)) return false;

  try {
    const supabase =
      createSupabaseServiceClient() as unknown as WorkspaceHasFeatureClient;
    const { data, error } = await supabase.rpc("workspace_has_feature", {
      ws: workspaceId,
      feature,
    });
    if (error) {
      console.error("[feature] workspace_has_feature failed", error);
      return null;
    }
    return data === true;
  } catch (err) {
    console.error("[feature] workspace feature check failed", err);
    return null;
  }
};

/** The same, closed: what cannot be read counts as not included. */
export const hasWorkspaceFeature = async (
  workspaceId: string | null | undefined,
  feature: PaidFeature,
): Promise<boolean> =>
  (await readWorkspaceFeature(workspaceId, feature)) === true;
