import { NextResponse } from "next/server";
import type { PublicResourceType } from "@/server/cookieConstants";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import { isLinkAlcActive } from "@/server/linkAlc";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { otpLinkUnavailability } from "@/modules/public-links/server/accessResolveOperation";
import { resolveEffectivePublicLanguage } from "@/modules/public-links/server/settings";
import type { OtpGate } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/otp`: the route's checks
 * before Sprint 3, unchanged. A code is asked for before the viewer is
 * verified and returns no content, so it has no room-status gate. It runs
 * when `PUBLIC_LINK_ACCESS_DECISION=legacy`. Since round 5 it also refuses
 * a revoked or expired link (`OTP_LINK_AVAILABILITY`, as on the shared path).
 */
export const legacyOtpGate: OtpGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
  email: normalizedEmail,
}) => {
  const resourceType: PublicResourceType = documentId
    ? "document"
    : "data_room";
  const resourceId = documentId ?? (dataRoomId as string);
  const resourceColumn = documentId ? "document_id" : "data_room_id";

  // Verify link exists
  const { data: link } = await supabase
    .from("links")
    .select(
      "id, document_id, data_room_id, workspace_id, public_language_override, revoked_at, expires_at, open_once, password_hash",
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

  const unavailable = otpLinkUnavailability({
    req,
    link,
    resourceType,
    resourceId,
    linkId,
  });
  if (unavailable) {
    return NextResponse.json(
      {
        error: unavailable === "REVOKED" ? "Link revoked" : "Link expired",
        code: unavailable,
        public_language: locale,
      },
      { status: 410 },
    );
  }

  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    linkId,
    normalizedEmail,
  );
  const alcActive =
    resourceType === "data_room"
      ? await isLinkAlcActive(supabase, linkId)
      : false;

  if (alcActive) {
    // ALC ignores allowlist but keeps blocklist as a hard deny.
    if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
      return NextResponse.json(
        {
          error: "Email not allowed for this link",
          code: "EMAIL_NOT_ALLOWED",
        },
        { status: 403 },
      );
    }
  } else {
    if (allowlistStatus.isActive && allowlistStatus.emailAllowed === false) {
      return NextResponse.json(
        {
          error: "Email not allowed for this link",
          code: "EMAIL_NOT_ALLOWED",
        },
        { status: 403 },
      );
    }
  }
  const emailForOtp = allowlistStatus.normalizedEmail ?? normalizedEmail;

  return {
    allowed: true,
    link,
    publicLanguage: locale,
    emailForOtp,
  };
};
