import { NextResponse } from "next/server";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { TrackerResourceType } from "@/lib/analytics/publicTracker";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  filterDataRoomContentByAlc,
  isAlcSeedEmpty,
  isLinkAlcActive,
} from "@/server/linkAlc";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import { fetchAllRows, loadWholeLists } from "@/lib/pagedQuery";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import {
  documentBelongsToLink,
  refuseUnavailableRoom,
} from "@/modules/public-links/server/accessDecision";
import type { DownloadGate, DownloadLink } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/download`: the route's
 * checks before Sprint 3, unchanged, plus the room-status gate. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyDownloadGate: DownloadGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
}) => {
  const resourceType: PublicResourceType = dataRoomId
    ? TrackerResourceType.DataRoom
    : TrackerResourceType.Document;
  const resourceId = dataRoomId ?? documentId;
  const resourceColumn = dataRoomId ? "data_room_id" : "document_id";

  const { data: linkRow } = await supabase
    .from("links" as never)
    .select(
      "id, document_id, data_room_id, workspace_id, email_verification, nda_gate, can_download, apply_watermark, dynamic_watermark_variables, dynamic_watermark_email, dynamic_watermark_ip, dynamic_watermark_datetime, watermark_id, open_once, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();

  const link =
    (linkRow as
      | (DownloadLink & {
          id: string;
          document_id: string | null;
          data_room_id: string | null;
          email_verification: boolean;
          nda_gate: boolean;
          can_download: boolean;
          apply_watermark: boolean;
          dynamic_watermark_variables: boolean;
          revoked_at: string | null;
          expires_at: string | null;
          open_once: boolean;
        })
      | null
      | undefined) ?? null;

  if (!link) {
    return NextResponse.json({ error: "Link not found" }, { status: 404 });
  }

  const availabilityError = getPublicLinkAvailabilityError(link);
  if (availabilityError) {
    const { status, ...payload } = availabilityError;
    return NextResponse.json(payload, { status });
  }

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }

  if (!link.can_download) {
    return NextResponse.json({ error: "Downloads disabled" }, { status: 403 });
  }

  const accessCookieName = getAccessCookieKey(resourceType, resourceId, linkId);
  const accessCookieValue = req.cookies.get(accessCookieName)?.value;
  if (!accessCookieValue) {
    return NextResponse.json(
      { error: "Access confirmation required" },
      { status: 401 },
    );
  }

  if (
    !isLinkAccessCookieValid(accessCookieValue, {
      resourceType,
      resourceId,
      linkId,
      passwordHash: link.password_hash,
    })
  ) {
    return NextResponse.json({ error: "Access expired" }, { status: 401 });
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
  const requiresVerifiedEmail = Boolean(
    link.email_verification ||
    link.nda_gate ||
    allowlistStatus.isActive ||
    alcActive ||
    (link.apply_watermark &&
      (link as { dynamic_watermark_email?: boolean }).dynamic_watermark_email),
  );
  let verifiedEmail: string | null =
    allowlistStatus.normalizedEmail ?? emailPayload?.email ?? null;

  if (requiresVerifiedEmail) {
    if (!emailPayload || !emailPayload.email) {
      return NextResponse.json(
        { error: "Email verification required" },
        { status: 401 },
      );
    }
    if (typeof emailPayload.exp === "number" && emailPayload.exp < Date.now()) {
      return NextResponse.json(
        { error: "Email verification expired" },
        { status: 401 },
      );
    }
    if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
      return NextResponse.json(
        { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
        { status: 403 },
      );
    }
    if (
      !alcActive &&
      allowlistStatus.isActive &&
      allowlistStatus.emailAllowed === false
    ) {
      return NextResponse.json(
        { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
        { status: 403 },
      );
    }
    verifiedEmail =
      allowlistStatus.normalizedEmail ?? emailPayload.email ?? null;
  }

  if (link.nda_gate) {
    if (!verifiedEmail) {
      return NextResponse.json(
        { error: "Email verification required" },
        { status: 401 },
      );
    }
    const { data: signature } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", verifiedEmail)
      .maybeSingle();

    if (!signature) {
      return NextResponse.json(
        { error: "NDA signature required" },
        { status: 403 },
      );
    }
    if (!signature.signed_pdf_path) {
      return NextResponse.json(
        { error: "Signed NDA is being prepared", code: "NDA_PDF_PENDING" },
        { status: 403 },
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

  const { data: doc } = await supabase
    .from("documents")
    .select(
      "id, title, file_type, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id, size_bytes",
    )
    .eq("id", documentId)
    .maybeSingle();

  if (!doc) {
    return NextResponse.json({ error: "Document not found" }, { status: 404 });
  }

  if (!documentBelongsToLink(link, doc)) {
    return dataRoomId
      ? NextResponse.json(
          { error: "Document not part of data room" },
          { status: 403 },
        )
      : NextResponse.json({ error: "Document not found" }, { status: 404 });
  }

  if (alcActive) {
    if (!verifiedEmail) {
      return NextResponse.json(
        { error: "Email verification required", code: "EMAIL_OTP_REQUIRED" },
        { status: 401 },
      );
    }

    const alcSeeds = await fetchLinkAlcViewerSeeds(supabase, {
      linkId,
      workspaceId: link.workspace_id,
      viewerEmail: verifiedEmail,
    }).catch((error) => {
      console.error("[Public Download] Failed to evaluate ALC", {
        linkId,
        workspaceId: link.workspace_id,
        error,
      });
      return null;
    });

    if (!alcSeeds || isAlcSeedEmpty(alcSeeds)) {
      return NextResponse.json(
        { error: "Access denied", code: "ALC_NOT_ALLOWED" },
        { status: 403 },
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
          return NextResponse.json(
            { error: "Access denied", code: "ALC_NOT_ALLOWED" },
            { status: 403 },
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
          "This room's files couldn't load.",
        );

        if (!alcFolders.ok) {
          console.error(
            "[Public Download] Folders for ALC did not load in full",
            {
              linkId,
              dataRoomId,
              reason: alcFolders.error.reason,
              cause: alcFolders.error.cause,
            },
          );
          return NextResponse.json(alcFolders.failure.body, {
            status: alcFolders.failure.status,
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
          return NextResponse.json(
            { error: "Access denied", code: "ALC_NOT_ALLOWED" },
            { status: 403 },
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
