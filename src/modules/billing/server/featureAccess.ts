import { NextResponse } from "next/server";
import { z } from "zod";

import type { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { hasWorkspaceFeature } from "@/server/workspaceFeature";
import { PAID_FEATURE_KEYS, type PaidFeature } from "../features";
import { isPaidFeatureInstalled } from "../installedFeatures";

export type WorkspaceFeatureAccess = {
  /** The workspace's effective plan includes the feature (server decision). */
  entitled: boolean;
  /** The add-on that serves the feature is installed in this build. */
  installed: boolean;
  /** The signed-in user owns the workspace. */
  isOwner: boolean;
};

export type WorkspaceFeaturesResponse = {
  features: Record<PaidFeature, WorkspaceFeatureAccess>;
};

type FeatureAccessDeps = {
  createSupabaseServerClient: typeof createSupabaseServerClient;
  hasWorkspaceFeature?: typeof hasWorkspaceFeature;
  isPaidFeatureInstalled?: typeof isPaidFeatureInstalled;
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

    const checkFeature = deps.hasWorkspaceFeature ?? hasWorkspaceFeature;
    const checkInstalled =
      deps.isPaidFeatureInstalled ?? isPaidFeatureInstalled;

    const entries = await Promise.all(
      PAID_FEATURE_KEYS.map(
        async (feature): Promise<[PaidFeature, WorkspaceFeatureAccess]> => [
          feature,
          {
            entitled: await checkFeature(workspaceId, feature),
            installed: checkInstalled(feature),
            isOwner,
          },
        ],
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
