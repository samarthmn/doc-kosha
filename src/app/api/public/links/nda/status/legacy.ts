import { NextResponse } from "next/server";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { TrackerResourceType } from "@/lib/analytics/publicTracker";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  isAlcSeedEmpty,
  isLinkAlcActive,
} from "@/server/linkAlc";
import { resolveEffectivePublicLanguage } from "@/modules/public-links/server/settings";
import type { NdaStatusGate } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/nda/status`: the route's
 * checks before Sprint 3, unchanged. It reads the viewer's own signature
 * state and returns no content, so it has no room-status gate. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyNdaStatusGate: NdaStatusGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
}) => {
  const resourceType: PublicResourceType = documentId
    ? TrackerResourceType.Document
    : TrackerResourceType.DataRoom;
  const resourceId = documentId ?? (dataRoomId as string);
  const resourceColumn = documentId ? "document_id" : "data_room_id";

  const { data: link, error: linkError } = await supabase
    .from("links")
    .select("id, workspace_id, public_language_override")
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();

  if (linkError) {
    console.error("[NDA Status API] Link query error:", linkError);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }

  if (!link) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }
  const locale = await resolveEffectivePublicLanguage({
    workspaceId: link.workspace_id,
    linkPublicLanguageOverride: link.public_language_override,
  });

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }

  // Read and verify cookie
  const cookieName = getEmailCookieKey(resourceType, resourceId, linkId);
  const cookieValue = req.cookies.get(cookieName)?.value;
  if (!cookieValue) {
    return NextResponse.json({ error: "Not verified" }, { status: 401 });
  }

  const payload = verifyVerifiedEmailCookie(cookieValue, {
    resourceType,
    resourceId,
    linkId,
  });
  if (!payload) {
    return NextResponse.json(
      { error: "Invalid or expired verification" },
      { status: 401 },
    );
  }

  const alcActive =
    resourceType === TrackerResourceType.DataRoom
      ? await isLinkAlcActive(supabase, linkId)
      : false;

  if (alcActive) {
    const allowlistStatus = await fetchLinkAllowlistStatus(
      supabase,
      linkId,
      payload.email,
    );
    if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
      return NextResponse.json(
        { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
        { status: 403 },
      );
    }

    const seeds = await fetchLinkAlcViewerSeeds(supabase, {
      linkId,
      workspaceId: link.workspace_id,
      viewerEmail: allowlistStatus.normalizedEmail ?? payload.email,
    }).catch((error) => {
      console.error("[NDA Status API] Failed to evaluate ALC", {
        linkId,
        workspaceId: link.workspace_id,
        error,
      });
      return null;
    });

    if (!seeds || isAlcSeedEmpty(seeds)) {
      return NextResponse.json(
        { error: "Access denied", code: "ALC_NOT_ALLOWED" },
        { status: 403 },
      );
    }
  }

  return {
    allowed: true,
    publicLanguage: locale,
    email: payload.email,
  };
};
