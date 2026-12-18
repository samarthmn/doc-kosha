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
import type { NdaSignGate } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/nda/sign`: the route's
 * checks before Sprint 3, unchanged (it already refused a disabled room). It
 * runs when `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyNdaSignGate: NdaSignGate = async ({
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

  const cookieName = getEmailCookieKey(resourceType, resourceId, linkId);
  const cookieValue = req.cookies.get(cookieName)?.value;
  if (!cookieValue) {
    return NextResponse.json(
      { error: "Email verification required" },
      { status: 401 },
    );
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

  const { email } = payload;

  // Get link and resource details
  const { data: link } = await supabase
    .from("links")
    .select(
      "workspace_id, nda_template_snapshot_html, public_language_override",
    )
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();
  if (!link) {
    return NextResponse.json({ error: "Link not found" }, { status: 404 });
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

  const ndaTemplateSnapshotHtml = link.nda_template_snapshot_html?.trim();
  if (!ndaTemplateSnapshotHtml) {
    return NextResponse.json(
      { error: "NDA template is required" },
      { status: 400 },
    );
  }

  const alcActive =
    resourceType === "data_room"
      ? await isLinkAlcActive(supabase, linkId)
      : false;

  if (alcActive) {
    const allowlistStatus = await fetchLinkAllowlistStatus(
      supabase,
      linkId,
      email,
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
      viewerEmail: allowlistStatus.normalizedEmail ?? email,
    }).catch((error) => {
      console.error("[NDA Sign] Failed to evaluate ALC", {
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

  const context =
    resourceType === "document"
      ? await supabase
          .from("documents")
          .select("title, workspace_id")
          .eq("id", resourceId)
          .maybeSingle()
      : await supabase
          .from("data_rooms")
          .select("name, workspace_id, is_disabled")
          .eq("id", resourceId)
          .maybeSingle();

  if (!context.data) {
    return NextResponse.json(
      {
        error:
          resourceType === "document"
            ? "Document not found"
            : "Data room not found",
      },
      { status: 404 },
    );
  }
  const resourceWorkspaceId = (context.data as { workspace_id?: string | null })
    .workspace_id;
  if (!resourceWorkspaceId) {
    return NextResponse.json(
      { error: "Resource has no workspace", code: "INVALID_STATE" },
      { status: 500 },
    );
  }
  if (resourceWorkspaceId !== link.workspace_id) {
    return NextResponse.json(
      { error: "Resource mismatch", code: "NOT_FOUND" },
      { status: 404 },
    );
  }

  if (
    resourceType === "data_room" &&
    (context.data as { is_disabled?: boolean }).is_disabled
  ) {
    return NextResponse.json(
      { error: "Data room disabled", code: "ROOM_DISABLED" },
      { status: 410 },
    );
  }

  return {
    allowed: true,
    link,
    publicLanguage: locale,
    email,
    ndaTemplateSnapshotHtml,
    resource: {
      title:
        resourceType === "document"
          ? ((context.data as { title?: string | null }).title ?? null)
          : ((context.data as { name?: string | null }).name ?? null),
      workspaceId: resourceWorkspaceId,
    },
  };
};
