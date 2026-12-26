import { NextResponse } from "next/server";
import { z } from "zod";

import {
  aiProcessingEnabledFor,
  aiProcessingOpenToEveryone,
  mcpAccessEnabledFor,
  mcpAccessOpenToEveryone,
  restApiEnabled,
} from "@/lib/featureSwitches";
import type { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { readWorkspaceFeature } from "@/server/workspaceFeature";
import {
  isPaidFeature,
  PAID_FEATURE_KEYS,
  type PaidFeature,
} from "../features";
import { isPaidFeatureInstalled } from "../installedFeatures";

/**
 * The server's whole answer for one paid feature in one workspace.
 * - `eligible`: the workspace's subscription includes the feature
 *   (public.workspace_has_feature; a paid-only feature needs an active
 *   subscription inside its period, not a trial).
 * - `installed`: Core serves the feature itself, or the linked add-on's
 *   manifest lists its key.
 * - `enabled`: the feature's server switch is on for this workspace (for
 *   everyone, or for named workspaces of which this is one); a feature without
 *   a switch is always enabled.
 * - `allowed`: all three. Only `allowed` permits the feature.
 * - `unreadable`: set when something could not be read. `allowed` is false
 *   then, but asking again may give another answer.
 */
export type FeatureAccess = {
  eligible: boolean;
  installed: boolean;
  enabled: boolean;
  allowed: boolean;
  unreadable?: true;
};

const NO_FEATURE_ACCESS: FeatureAccess = Object.freeze({
  eligible: false,
  installed: false,
  enabled: false,
  allowed: false,
});

type FeatureSwitch = {
  /** On for this workspace. */
  enabledFor: (workspaceId: string | null | undefined) => boolean;
  /** On for every workspace. */
  openToEveryone: () => boolean;
};

// The server switch behind each paid feature (src/lib/featureSwitches.ts).
// null: the feature has no switch and is always enabled.
const FEATURE_SWITCHES: Readonly<Record<PaidFeature, FeatureSwitch | null>> = {
  audit_export: null,
  rest_api: { enabledFor: restApiEnabled, openToEveryone: restApiEnabled },
  mcp_access: {
    enabledFor: mcpAccessEnabledFor,
    openToEveryone: mcpAccessOpenToEveryone,
  },
  ai_processing: {
    enabledFor: aiProcessingEnabledFor,
    openToEveryone: aiProcessingOpenToEveryone,
  },
};

const readFeatureSwitch = (
  feature: string,
  read: (featureSwitch: FeatureSwitch) => boolean,
): boolean => {
  if (!isPaidFeature(feature)) return false;
  const featureSwitch = FEATURE_SWITCHES[feature];
  if (featureSwitch === null) return true;
  try {
    return read(featureSwitch);
  } catch (err) {
    console.error("[feature] feature switch could not be read", err);
    return false;
  }
};

/**
 * True when the feature's server switch is on for this workspace, or the
 * feature has no switch. An unknown feature, or a switch that cannot be read,
 * gives false; so does a switch open to named workspaces only when the
 * workspace is missing, malformed or not named.
 */
export const isPaidFeatureEnabled = (
  feature: string,
  workspaceId: string | null | undefined,
): boolean =>
  readFeatureSwitch(feature, ({ enabledFor }) => enabledFor(workspaceId));

/**
 * True when the feature's server switch is on for every workspace, or the
 * feature has no switch. Price lists and anything else that speaks to everyone
 * ask this: a feature open to named workspaces only is not announced, not even
 * to those workspaces.
 */
export const isPaidFeatureOpenToEveryone = (feature: string): boolean =>
  readFeatureSwitch(feature, ({ openToEveryone }) => openToEveryone());

export type FeatureAccessCheckDeps = {
  hasWorkspaceFeature?: typeof readWorkspaceFeature;
  isPaidFeatureInstalled?: typeof isPaidFeatureInstalled;
  isPaidFeatureEnabled?: typeof isPaidFeatureEnabled;
};

/**
 * Eligible, installed, enabled and allowed for one paid feature in one
 * workspace, decided on the server. Fails closed: an unknown feature, a
 * missing or malformed workspace id or any error leaves the affected values
 * false, and `allowed` is true only when all three are.
 */
export async function getFeatureAccess(
  workspaceId: string | null | undefined,
  feature: string,
  deps: FeatureAccessCheckDeps = {},
): Promise<FeatureAccess> {
  if (!isPaidFeature(feature)) return { ...NO_FEATURE_ACCESS };

  const checkEligible = deps.hasWorkspaceFeature ?? readWorkspaceFeature;
  const checkInstalled = deps.isPaidFeatureInstalled ?? isPaidFeatureInstalled;
  const checkEnabled = deps.isPaidFeatureEnabled ?? isPaidFeatureEnabled;

  let installed = false;
  let enabled = false;
  let unreadable = false;
  try {
    installed = checkInstalled(feature) === true;
    enabled = checkEnabled(feature, workspaceId) === true;
  } catch (err) {
    console.error("[feature] feature installation or switch check failed", err);
    installed = false;
    enabled = false;
    unreadable = true;
  }

  let eligible = false;
  try {
    const answer = await checkEligible(workspaceId, feature);
    eligible = answer === true;
    if (answer === null) unreadable = true;
  } catch (err) {
    console.error("[feature] feature eligibility check failed", err);
    eligible = false;
    unreadable = true;
  }

  return {
    eligible,
    installed,
    enabled,
    allowed: eligible && installed && enabled,
    ...(unreadable ? { unreadable: true as const } : {}),
  };
}

export type WorkspaceFeatureAccess = {
  /** The workspace's subscription includes the feature (server decision). */
  entitled: boolean;
  /** The feature is installed in this build (Core or the add-on serves it). */
  installed: boolean;
  /**
   * The feature's server switch is on for this workspace (features without a
   * switch: true).
   */
  enabled: boolean;
  /**
   * The switch is on for every workspace, so a plan list may name the feature.
   */
  openToEveryone: boolean;
  /** The signed-in user owns the workspace. */
  isOwner: boolean;
};

export type WorkspaceFeaturesResponse = {
  features: Record<PaidFeature, WorkspaceFeatureAccess>;
};

type FeatureAccessDeps = FeatureAccessCheckDeps & {
  createSupabaseServerClient: typeof createSupabaseServerClient;
};

const QuerySchema = z.object({
  workspaceId: z.string().uuid(),
});

const NO_STORE = { "Cache-Control": "no-store" } as const;

const errorResponse = (status: number, code: string, error: string) =>
  NextResponse.json({ error, code }, { status, headers: NO_STORE });

// GET /api/billing/features?workspaceId=
// Signed-in workspace members only. Every value is decided here from the
// session and the database; nothing the browser sends is trusted beyond the
// workspace id, which is checked against the caller's membership.
export async function handleWorkspaceFeaturesRequest(
  req: Request,
  deps: FeatureAccessDeps,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    const parsed = QuerySchema.safeParse({
      workspaceId: url.searchParams.get("workspaceId") ?? undefined,
    });
    if (!parsed.success) {
      return errorResponse(400, "INVALID_REQUEST", "Invalid request");
    }
    const { workspaceId } = parsed.data;

    const supabase = await deps.createSupabaseServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return errorResponse(401, "UNAUTHORIZED", "Unauthorized");
    }

    const { data: isMember, error: memberError } = await supabase.rpc(
      "is_workspace_member",
      { ws: workspaceId },
    );
    if (memberError) {
      return errorResponse(500, "SERVER_ERROR", "Server error");
    }
    if (isMember !== true) {
      return errorResponse(403, "FORBIDDEN", "Forbidden");
    }

    const { data: ownerRole, error: ownerError } = await supabase.rpc(
      "has_workspace_role",
      { ws: workspaceId, roles: ["owner"] },
    );
    if (ownerError) {
      return errorResponse(500, "SERVER_ERROR", "Server error");
    }
    const isOwner = ownerRole === true;

    const entries = await Promise.all(
      PAID_FEATURE_KEYS.map(
        async (feature): Promise<[PaidFeature, WorkspaceFeatureAccess]> => {
          const access = await getFeatureAccess(workspaceId, feature, deps);
          return [
            feature,
            {
              entitled: access.eligible,
              installed: access.installed,
              enabled: access.enabled,
              openToEveryone: isPaidFeatureOpenToEveryone(feature),
              isOwner,
            },
          ];
        },
      ),
    );

    const body: WorkspaceFeaturesResponse = {
      features: Object.fromEntries(entries) as Record<
        PaidFeature,
        WorkspaceFeatureAccess
      >,
    };
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    console.error("[billing/features] error", err);
    return errorResponse(500, "SERVER_ERROR", "Server error");
  }
}
