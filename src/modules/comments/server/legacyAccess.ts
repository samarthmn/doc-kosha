import type { NextRequest } from "next/server";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { requiresVerifiedViewerEmail } from "@/lib/publicLinkEmailPolicy";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getAccessCookieKey,
  getEmailCookieKey,
} from "@/server/cookieConstants";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import {
  fetchLinkAllowlistStatus,
  isLinkAllowlistAccessDenied,
  normalizeViewerEmail,
} from "@/server/linkAllowlist";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import {
  documentBelongsToLink,
  loadRoomStatus,
  ROOM_DISABLED_CODE,
  ROOM_DISABLED_ERROR,
  ROOM_DISABLED_STATUS,
} from "@/modules/public-links/server/accessDecision";
import type { Tables } from "@/types/generated/supabase";
import { CommentsApiError } from "./errors";

/**
 * The comment routes' gates from before Sprint 3, used when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`: link, availability, entitlement,
 * comments option, access cookie, allow list. Variant (a) adds, on this path
 * too, the verified email where the link requires one, the NDA signature with
 * a ready PDF where the link has an NDA (the file route's rule and answers),
 * then the room status. Answers match the shared decision's
 * (`COMMENT_GATES` in `src/modules/public-links/server/accessViewerOperations.ts`).
 */

type LegacyCommentsAccess = {
  link: Tables<"links">;
  documentId: string;
  verifiedEmail: string | null;
};

const readVerifiedEmail = (
  req: NextRequest,
  resourceType: "document" | "data_room",
  resourceId: string,
  linkId: string,
): string | null => {
  const cookieName = getEmailCookieKey(resourceType, resourceId, linkId);
  const cookieValue = req.cookies.get(cookieName)?.value;
  const payload = cookieValue
    ? verifyVerifiedEmailCookie(cookieValue, {
        resourceType,
        resourceId,
        linkId,
      })
    : null;

  if (!payload?.email) {
    return null;
  }

  return normalizeViewerEmail(payload.email);
};

const hasValidAccessCookie = (
  req: NextRequest,
  documentId: string,
  linkId: string,
  passwordHash: string | null,
): boolean => {
  const cookieName = getAccessCookieKey("document", documentId, linkId);
  return isLinkAccessCookieValid(req.cookies.get(cookieName)?.value, {
    resourceType: "document",
    resourceId: documentId,
    linkId,
    passwordHash,
  });
};

export const legacyCommentsAccess = async (
  req: NextRequest,
  params: { linkId: string; documentId: string },
): Promise<LegacyCommentsAccess> => {
  const supabase = createSupabaseServiceClient();

  const { data: link, error: linkError } = await supabase
    .from("links")
    .select("*")
    .eq("id", params.linkId)
    .eq("document_id", params.documentId)
    .maybeSingle();

  if (linkError || !link) {
    throw new CommentsApiError(404, "LINK_NOT_FOUND", "Link not found");
  }

  const availabilityError = getPublicLinkAvailabilityError(link);
  if (availabilityError) {
    throw new CommentsApiError(
      availabilityError.status,
      availabilityError.code,
      availabilityError.error,
    );
  }

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    throw new CommentsApiError(404, "LINK_NOT_FOUND", "Link not found");
  }

  if (!link.comments_enabled) {
    throw new CommentsApiError(
      403,
      "COMMENTS_DISABLED",
      "Comments are disabled for this link",
    );
  }

  if (
    !hasValidAccessCookie(
      req,
      params.documentId,
      params.linkId,
      link.password_hash,
    )
  ) {
    throw new CommentsApiError(
      401,
      "ACCESS_CONFIRMATION_REQUIRED",
      "Access confirmation required",
    );
  }

  const documentScopeEmail = readVerifiedEmail(
    req,
    "document",
    params.documentId,
    params.linkId,
  );
  const dataRoomScopeEmail = link.data_room_id
    ? readVerifiedEmail(req, "data_room", link.data_room_id, params.linkId)
    : null;
  const verifiedEmail = documentScopeEmail ?? dataRoomScopeEmail ?? null;
  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    params.linkId,
    verifiedEmail,
  );
  const normalizedVerifiedEmail =
    allowlistStatus.normalizedEmail ?? verifiedEmail ?? null;

  if (isLinkAllowlistAccessDenied(allowlistStatus)) {
    throw new CommentsApiError(
      403,
      "EMAIL_NOT_ALLOWED",
      "Email not allowed for this link",
    );
  }

  // Variant (a): verified email where the link requires one.
  const emailRequired = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: link.collect_email_for_analytics,
    dynamicWatermarkEmail: link.apply_watermark && link.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive,
  });
  if (emailRequired && !normalizedVerifiedEmail) {
    throw new CommentsApiError(
      401,
      "EMAIL_VERIFICATION_REQUIRED",
      "Email verification required",
    );
  }

  // Variant (a): NDA signature with a ready PDF where the link has an NDA.
  if (link.nda_gate) {
    if (!normalizedVerifiedEmail) {
      throw new CommentsApiError(
        401,
        "EMAIL_VERIFICATION_REQUIRED",
        "Email verification required",
      );
    }
    const { data: signature, error: signatureError } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", params.linkId)
      .eq("email", normalizedVerifiedEmail)
      .maybeSingle();
    if (signatureError) {
      console.error("[Comments] NDA signature lookup failed", {
        linkId: params.linkId,
        error: signatureError,
      });
    }
    if (!signature) {
      throw new CommentsApiError(
        403,
        "NDA_SIGNATURE_REQUIRED",
        "NDA signature required",
      );
    }
    if (!signature.signed_pdf_path) {
      throw new CommentsApiError(
        403,
        "NDA_PDF_PENDING",
        "Signed NDA is being prepared",
      );
    }
  }

  // Room status (Sprint 3), after the identity gates.
  if (link.data_room_id) {
    const status = await loadRoomStatus(
      supabase,
      link.data_room_id,
      link.workspace_id,
    );
    if (!status.ok) {
      throw status.reason === "disabled"
        ? new CommentsApiError(
            ROOM_DISABLED_STATUS,
            ROOM_DISABLED_CODE,
            ROOM_DISABLED_ERROR,
          )
        : new CommentsApiError(404, "NOT_FOUND", "Data room not found");
    }
  }

  const { data: document } = await supabase
    .from("documents")
    .select("workspace_id, data_room_id")
    .eq("id", params.documentId)
    .maybeSingle();
  if (!document || !documentBelongsToLink(link, document)) {
    throw new CommentsApiError(404, "LINK_NOT_FOUND", "Link not found");
  }

  return {
    link,
    documentId: params.documentId,
    verifiedEmail: normalizedVerifiedEmail,
  };
};
