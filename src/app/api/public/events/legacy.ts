import { NextRequest, NextResponse } from "next/server";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { TrackerResourceType } from "@/lib/analytics/publicTracker";
import {
  fetchLinkAllowlistStatus,
  normalizeViewerEmail,
} from "@/server/linkAllowlist";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import {
  requiresVerifiedViewerEmail,
  shouldPersistViewerEmail,
} from "@/lib/publicLinkEmailPolicy";
import { isLinkAlcActive } from "@/server/linkAlc";
import type { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  documentBelongsToLink,
  loadRoomStatus,
  ROOM_DISABLED_CODE,
  ROOM_DISABLED_ERROR,
  ROOM_DISABLED_STATUS,
} from "@/modules/public-links/server/accessDecision";
import type { AccessContext, EventsGate, ResourceType } from "./handler";

type AccessError = {
  status: number;
  code: string;
  message: string;
};

// The link's password hash travels beside the context, not in it: the
// context is spread into what the event and feedback handlers receive.
type AccessResult =
  | { context: AccessContext; linkPasswordHash: string | null }
  | { error: AccessError };

const accessError = (
  status: number,
  code: string,
  message: string,
): { error: AccessError } =>
  ({
    error: {
      status,
      code,
      message,
    },
  }) as const;

type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

/** The room-status gate in this route's `{ error, code }` answer. */
const roomStatusError = async (
  supabase: ServiceClient,
  dataRoomId: string,
  linkWorkspaceId: string,
): Promise<{ error: AccessError } | null> => {
  const status = await loadRoomStatus(supabase, dataRoomId, linkWorkspaceId);
  if (status.ok) return null;
  return status.reason === "disabled"
    ? accessError(ROOM_DISABLED_STATUS, ROOM_DISABLED_CODE, ROOM_DISABLED_ERROR)
    : accessError(404, "DATA_ROOM_NOT_FOUND", "Data room not found");
};

const cookieValid = (
  cookieValue: string | undefined,
  resourceType: ResourceType,
  resourceId: string,
  linkId: string,
  passwordHash: string | null,
) =>
  isLinkAccessCookieValid(cookieValue, {
    resourceType: resourceType as unknown as PublicResourceType,
    resourceId,
    linkId,
    passwordHash,
  });

const readVerifiedEmail = (
  req: NextRequest,
  resourceType: PublicResourceType,
  resourceId: string,
  linkId: string,
): string | null => {
  const emailCookieName = getEmailCookieKey(resourceType, resourceId, linkId);
  const emailCookieValue = req.cookies.get(emailCookieName)?.value;
  const emailPayload = emailCookieValue
    ? verifyVerifiedEmailCookie(emailCookieValue, {
        resourceType,
        resourceId,
        linkId,
      })
    : null;
  if (!emailPayload?.email) {
    return null;
  }
  return normalizeViewerEmail(emailPayload.email);
};

async function ensureDocumentAccess(
  req: NextRequest,
  supabase: ServiceClient,
  linkId: string,
  resourceId: string,
): Promise<AccessResult> {
  const { data: link } = await supabase
    .from("links")
    .select(
      "id, document_id, data_room_id, workspace_id, email_verification, nda_gate, collect_email_for_analytics, show_feedback, apply_watermark, dynamic_watermark_email, open_once, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .maybeSingle();

  if (!link) {
    return accessError(404, "LINK_NOT_FOUND", "Link not found");
  }

  const availabilityError = getPublicLinkAvailabilityError(link);
  if (availabilityError) {
    return accessError(
      availabilityError.status,
      availabilityError.code,
      availabilityError.error,
    );
  }

  const { data: doc } = await supabase
    .from("documents")
    .select("id, workspace_id, data_room_id, file_type, storage_path")
    .eq("id", resourceId)
    .maybeSingle();

  if (!doc) {
    return accessError(404, "DOCUMENT_NOT_FOUND", "Document not found");
  }

  const isDocumentLink = link.document_id === resourceId;
  const matchesDataRoomLink =
    Boolean(link.data_room_id) && link.data_room_id === doc.data_room_id;

  if (
    (!isDocumentLink && !matchesDataRoomLink) ||
    !documentBelongsToLink(link, doc)
  ) {
    return accessError(404, "LINK_NOT_FOUND", "Link not found");
  }

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return accessError(404, "LINK_NOT_FOUND", "Link not found");
  }

  const accessCookieName = getAccessCookieKey(
    TrackerResourceType.Document,
    resourceId,
    linkId,
  );
  const accessCookieValue = req.cookies.get(accessCookieName)?.value;
  if (
    !cookieValid(
      accessCookieValue,
      TrackerResourceType.Document,
      resourceId,
      linkId,
      link.password_hash,
    )
  ) {
    return accessError(
      401,
      "ACCESS_CONFIRMATION_REQUIRED",
      "Access confirmation required",
    );
  }

  const isDataRoomLinkContext =
    Boolean(link.data_room_id) &&
    Boolean(doc.data_room_id) &&
    link.data_room_id === doc.data_room_id;
  const documentScopeEmail = readVerifiedEmail(
    req,
    TrackerResourceType.Document,
    resourceId,
    linkId,
  );
  const dataRoomScopeEmail =
    isDataRoomLinkContext && link.data_room_id
      ? readVerifiedEmail(
          req,
          TrackerResourceType.DataRoom,
          link.data_room_id,
          linkId,
        )
      : null;
  const resolvedEmail = documentScopeEmail ?? dataRoomScopeEmail ?? null;
  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    link.id,
    resolvedEmail,
  );
  const alcActive =
    isDataRoomLinkContext && (await isLinkAlcActive(supabase, link.id));
  const requiresVerifiedEmail = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: link.collect_email_for_analytics,
    dynamicWatermarkEmail: link.apply_watermark && link.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive || alcActive,
  });
  const verifiedEmail =
    allowlistStatus.normalizedEmail ?? resolvedEmail ?? null;

  if (requiresVerifiedEmail && !verifiedEmail) {
    return accessError(
      401,
      "EMAIL_VERIFICATION_REQUIRED",
      "Email verification required",
    );
  }
  if (allowlistStatus.isActive && allowlistStatus.emailAllowed === false) {
    return accessError(
      403,
      "EMAIL_NOT_ALLOWED",
      "Email not allowed for this link",
    );
  }
  if (link.nda_gate && verifiedEmail) {
    const { data: signature } = await supabase
      .from("nda_signatures")
      .select("id")
      .eq("link_id", link.id)
      .eq("email", verifiedEmail)
      .maybeSingle();
    if (!signature) {
      return accessError(
        403,
        "NDA_SIGNATURE_REQUIRED",
        "NDA signature required",
      );
    }
  }

  // Room status (Sprint 3): no events are recorded in a disabled room.
  if (isDataRoomLinkContext && link.data_room_id) {
    const roomUnavailable = await roomStatusError(
      supabase,
      link.data_room_id,
      link.workspace_id,
    );
    if (roomUnavailable) return roomUnavailable;
  }

  const collectEmailForAnalytics = shouldPersistViewerEmail({
    collectEmailForAnalytics: Boolean(link.collect_email_for_analytics),
    verifiedEmail,
  });

  return {
    context: {
      workspaceId: doc.workspace_id,
      verifiedEmail,
      collectEmailForAnalytics,
      showFeedback: Boolean(link.show_feedback),
      linkResourceType: link.data_room_id ? "data_room" : "document",
      documentFileType: doc.file_type,
      documentStoragePath: doc.storage_path,
    },
    linkPasswordHash: link.password_hash,
  } as const;
}

async function ensureDataRoomAccess(
  req: NextRequest,
  supabase: ServiceClient,
  linkId: string,
  resourceId: string,
): Promise<AccessResult> {
  const { data: link } = await supabase
    .from("links")
    .select(
      "id, data_room_id, workspace_id, email_verification, nda_gate, collect_email_for_analytics, show_feedback, apply_watermark, dynamic_watermark_email, open_once, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .eq("data_room_id", resourceId)
    .maybeSingle();

  if (!link) {
    return accessError(404, "LINK_NOT_FOUND", "Link not found");
  }

  const availabilityError = getPublicLinkAvailabilityError(link);
  if (availabilityError) {
    return accessError(
      availabilityError.status,
      availabilityError.code,
      availabilityError.error,
    );
  }

  const { data: dataRoom } = await supabase
    .from("data_rooms")
    .select("id, workspace_id")
    .eq("id", resourceId)
    .maybeSingle();

  if (!dataRoom) {
    return accessError(404, "DATA_ROOM_NOT_FOUND", "Data room not found");
  }

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return accessError(404, "LINK_NOT_FOUND", "Link not found");
  }

  const accessCookieName = getAccessCookieKey(
    TrackerResourceType.DataRoom,
    resourceId,
    linkId,
  );
  const accessCookieValue = req.cookies.get(accessCookieName)?.value;
  if (
    !cookieValid(
      accessCookieValue,
      TrackerResourceType.DataRoom,
      resourceId,
      linkId,
      link.password_hash,
    )
  ) {
    return accessError(
      401,
      "ACCESS_CONFIRMATION_REQUIRED",
      "Access confirmation required",
    );
  }

  const scopedEmail = readVerifiedEmail(
    req,
    TrackerResourceType.DataRoom,
    resourceId,
    linkId,
  );
  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    link.id,
    scopedEmail,
  );
  const alcActive = await isLinkAlcActive(supabase, link.id);
  const requiresVerifiedEmail = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: link.collect_email_for_analytics,
    dynamicWatermarkEmail: link.apply_watermark && link.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive || alcActive,
  });
  const verifiedEmail = allowlistStatus.normalizedEmail ?? scopedEmail ?? null;
  if (requiresVerifiedEmail && !verifiedEmail) {
    return accessError(
      401,
      "EMAIL_VERIFICATION_REQUIRED",
      "Email verification required",
    );
  }
  if (allowlistStatus.isActive && allowlistStatus.emailAllowed === false) {
    return accessError(
      403,
      "EMAIL_NOT_ALLOWED",
      "Email not allowed for this link",
    );
  }

  // Room status (Sprint 3): no events are recorded in a disabled room.
  const roomUnavailable = await roomStatusError(
    supabase,
    resourceId,
    link.workspace_id,
  );
  if (roomUnavailable) return roomUnavailable;

  const collectEmailForAnalytics = shouldPersistViewerEmail({
    collectEmailForAnalytics: Boolean(link.collect_email_for_analytics),
    verifiedEmail,
  });

  return {
    context: {
      workspaceId: dataRoom.workspace_id,
      verifiedEmail,
      collectEmailForAnalytics,
      showFeedback: Boolean(link.show_feedback),
      linkResourceType: "data_room",
    },
    linkPasswordHash: link.password_hash,
  } as const;
}

async function ensureAccess(
  req: NextRequest,
  supabase: ServiceClient,
  linkId: string,
  resourceId: string,
  resourceType: ResourceType,
): Promise<AccessResult> {
  if (resourceType === TrackerResourceType.Document) {
    return ensureDocumentAccess(req, supabase, linkId, resourceId);
  }
  if (resourceType === TrackerResourceType.DataRoom) {
    return ensureDataRoomAccess(req, supabase, linkId, resourceId);
  }
  return accessError(
    400,
    "UNSUPPORTED_RESOURCE_TYPE",
    "Unsupported resource type for public analytics",
  );
}

/**
 * The legacy gate stage of `POST /api/public/events`: the route's checks
 * before Sprint 3, unchanged, plus the room-status gate. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyEventsGate: EventsGate = async ({
  req,
  supabase,
  linkId,
  resourceId,
  resourceType,
}) => {
  const access = await ensureAccess(
    req,
    supabase,
    linkId,
    resourceId,
    resourceType,
  );
  if ("error" in access) {
    return NextResponse.json(
      { error: access.error.message, code: access.error.code },
      { status: access.error.status },
    );
  }
  return { allowed: true, ...access };
};
