import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { TrackerResourceType } from "@/lib/analytics/publicTracker";
import { evaluateWorkspaceBandwidthLimit } from "@/server/workspaceUsage";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  filterDataRoomContentByAlc,
  isAlcSeedEmpty,
  isLinkAlcActive,
} from "@/server/linkAlc";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import { requiresVerifiedViewerEmail } from "@/lib/publicLinkEmailPolicy";
import { createPublicFileInfrastructureFailureResponse } from "@/server/publicFileRouteDiagnostics";
import { fetchAllRows, loadWholeLists } from "@/lib/pagedQuery";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import {
  documentBelongsToLink,
  refuseUnavailableRoom,
} from "@/modules/public-links/server/accessDecision";
import { createBandwidthLimitResponse, type FileGate } from "./handler";

/**
 * The legacy gate stage of `GET`/`HEAD /api/public/links/file`: the route's
 * checks before Sprint 3, unchanged, plus the room-status gate. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyFileGate: FileGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
  requestId,
}) => {
  const resourceType: PublicResourceType = dataRoomId
    ? TrackerResourceType.DataRoom
    : TrackerResourceType.Document;
  const resourceId = dataRoomId ?? documentId;
  const resourceColumn = dataRoomId ? "data_room_id" : "document_id";

  const { data: link } = await supabase
    .from("links")
    .select(
      "id, document_id, data_room_id, workspace_id, email_verification, nda_gate, collect_email_for_analytics, can_download, apply_watermark, dynamic_watermark_email, dynamic_watermark_ip, dynamic_watermark_datetime, watermark_id, open_once, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();
  if (!link) {
    return new Response(JSON.stringify({ error: "Link not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const availabilityError = getPublicLinkAvailabilityError(link);
  if (availabilityError) {
    const { status, ...payload } = availabilityError;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const linkSettings = link as {
    can_download?: boolean;
    apply_watermark?: boolean;
    dynamic_watermark_email?: boolean;
    dynamic_watermark_ip?: boolean;
    dynamic_watermark_datetime?: boolean;
    collect_email_for_analytics?: boolean;
    watermark_id?: string | null;
  };

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return new Response(JSON.stringify({ error: "Link not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Validate access cookie (set by resolve)
  const accessCookieName = getAccessCookieKey(resourceType, resourceId, linkId);
  const accessCookieValue = req.cookies.get(accessCookieName)?.value;
  if (!accessCookieValue) {
    return new Response(JSON.stringify({ error: "Access required" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (
    !isLinkAccessCookieValid(accessCookieValue, {
      resourceType,
      resourceId,
      linkId,
      passwordHash: link.password_hash,
    })
  ) {
    return new Response(JSON.stringify({ error: "Access expired" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const emailCookieName = getEmailCookieKey(resourceType, resourceId, linkId);
  const emailCookieValue = req.cookies.get(emailCookieName)?.value;
  const emailPayload = emailCookieValue
    ? verifyVerifiedEmailCookie(emailCookieValue, {
        resourceType,
        resourceId,
        linkId,
      })
    : null;
  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    linkId,
    emailPayload?.email ?? null,
  );
  const alcActive =
    Boolean(dataRoomId) && (await isLinkAlcActive(supabase, linkId));
  const requiresVerifiedEmail = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: linkSettings.collect_email_for_analytics,
    dynamicWatermarkEmail:
      linkSettings.apply_watermark && linkSettings.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive || alcActive,
  });
  let verifiedEmail: string | null = null;

  if (requiresVerifiedEmail) {
    if (!emailPayload || !emailPayload.email) {
      return new Response(
        JSON.stringify({ error: "Email verification required" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }
    if (typeof emailPayload.exp === "number" && emailPayload.exp < Date.now()) {
      return new Response(
        JSON.stringify({ error: "Email verification expired" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }
    if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
      return new Response(
        JSON.stringify({
          error: "Email not allowed",
          code: "EMAIL_NOT_ALLOWED",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
    if (
      !alcActive &&
      allowlistStatus.isActive &&
      allowlistStatus.emailAllowed === false
    ) {
      return new Response(
        JSON.stringify({
          error: "Email not allowed",
          code: "EMAIL_NOT_ALLOWED",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
    verifiedEmail =
      allowlistStatus.normalizedEmail ?? emailPayload.email ?? null;
  }

  if (link.nda_gate) {
    const emailForNda = verifiedEmail ?? emailPayload?.email ?? null;
    if (!emailForNda) {
      return new Response(
        JSON.stringify({ error: "Email verification required" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }
    const { data: signature } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", emailForNda)
      .maybeSingle();
    if (!signature) {
      return new Response(JSON.stringify({ error: "NDA signature required" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!signature.signed_pdf_path) {
      return new Response(
        JSON.stringify({
          error: "Signed NDA is being prepared",
          code: "NDA_PDF_PENDING",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  // Room status (Sprint 3): a disabled room returns no bytes and no URL.
  if (dataRoomId) {
    const roomUnavailable = await refuseUnavailableRoom(
      supabase,
      dataRoomId,
      link.workspace_id,
    );
    if (roomUnavailable) return roomUnavailable;
  }

  // Lookup document path
  const { data: doc } = await supabase
    .from("documents")
    .select(
      "id, storage_path, converted_storage_path, conversion_status, workspace_id, file_type, title, data_room_id, folder_id, size_bytes",
    )
    .eq("id", documentId)
    .maybeSingle();
  if (!doc) {
    return new Response(JSON.stringify({ error: "Document not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  const targetWorkspaceId = doc.workspace_id ?? link.workspace_id;
  const currentBandwidthEvaluation = await evaluateWorkspaceBandwidthLimit(
    targetWorkspaceId,
    0,
  );
  if (currentBandwidthEvaluation.shouldBlock) {
    return createBandwidthLimitResponse();
  }

  if (!documentBelongsToLink(link, doc)) {
    return new Response(
      JSON.stringify({
        error: dataRoomId
          ? "Document not part of data room"
          : "Document not found",
      }),
      {
        status: dataRoomId ? 403 : 404,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  if (alcActive) {
    if (!verifiedEmail) {
      return new Response(
        JSON.stringify({
          error: "Email verification required",
          code: "EMAIL_OTP_REQUIRED",
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }

    const alcSeedsResult = await fetchLinkAlcViewerSeeds(supabase, {
      linkId,
      workspaceId: link.workspace_id,
      viewerEmail: verifiedEmail,
    })
      .then((seeds) => ({ ok: true as const, seeds }))
      .catch(() => ({ ok: false as const }));

    if (!alcSeedsResult.ok) {
      return createPublicFileInfrastructureFailureResponse({
        requestId,
        operation: "alc_seed_lookup",
        reasonCode: "alc_seed_lookup_failed",
        status: 503,
        code: "ACCESS_EVALUATION_UNAVAILABLE",
        message: "Access evaluation is temporarily unavailable",
      });
    }

    const alcSeeds = alcSeedsResult.seeds;

    if (isAlcSeedEmpty(alcSeeds)) {
      return new Response(
        JSON.stringify({ error: "Access denied", code: "ALC_NOT_ALLOWED" }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }

    if (!alcSeeds.roomAllowed) {
      const docAllowedExplicitly =
        alcSeeds.allowedDocumentSeedIds.has(documentId);

      if (!docAllowedExplicitly) {
        const docFolderId =
          (doc as { folder_id?: string | null }).folder_id ?? null;
        const shouldCheckFolderRules =
          alcSeeds.allowedFolderSeedIds.size > 0 && Boolean(docFolderId);

        if (!shouldCheckFolderRules) {
          return new Response(
            JSON.stringify({
              error: "Access denied",
              code: "ALC_NOT_ALLOWED",
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }

        // Folder rules are judged on the room's whole folder tree; a
        // partial tree would refuse files in folders past the first page.
        const alcFolders = await loadWholeLists(
          fetchAllRows((from, to) =>
            supabase
              .from("folders")
              .select("id, parent_folder_id")
              .eq("data_room_id", dataRoomId as string)
              .order("id", { ascending: true })
              .range(from, to),
          ),
          "Access evaluation is temporarily unavailable",
        );

        if (!alcFolders.ok) {
          return createPublicFileInfrastructureFailureResponse({
            requestId,
            operation: "alc_folder_lookup",
            reasonCode:
              alcFolders.error.reason === "too_many_rows"
                ? "alc_folder_lookup_too_many_rows"
                : "alc_folder_lookup_failed",
            status: alcFolders.failure.status,
            code: "ACCESS_EVALUATION_UNAVAILABLE",
            message: alcFolders.failure.body.error,
          });
        }

        const { allowedDocumentIds } = filterDataRoomContentByAlc({
          folders: alcFolders.lists,
          documents: [{ id: documentId, folder_id: docFolderId }],
          roomAllowed: alcSeeds.roomAllowed,
          allowedFolderSeedIds: alcSeeds.allowedFolderSeedIds,
          allowedDocumentSeedIds: alcSeeds.allowedDocumentSeedIds,
        });

        if (!allowedDocumentIds.has(documentId)) {
          return new Response(
            JSON.stringify({
              error: "Access denied",
              code: "ALC_NOT_ALLOWED",
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
      }
    }
  }

  return {
    allowed: true,
    link,
    document: doc,
    viewer: {
      resourceType,
      resourceId,
      accessCookieName,
      emailCookieName,
      verifiedEmail,
    },
  };
};
