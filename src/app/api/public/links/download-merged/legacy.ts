import { NextResponse } from "next/server";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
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
import { refuseUnavailableRoom } from "@/modules/public-links/server/accessDecision";
import {
  ROOM_LIST_FAILED_MESSAGE,
  type DocumentRecord,
  type MergedDownloadGate,
} from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/download-merged`: the
 * route's checks before Sprint 3, plus the room-status and NDA gates. It
 * runs when `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyMergedDownloadGate: MergedDownloadGate = async ({
  req,
  supabase,
  linkId,
  dataRoomId,
}) => {
  const resourceType: PublicResourceType = "data_room";
  const resourceId = dataRoomId;
  const resourceColumn = "data_room_id";

  const { data: link } = await supabase
    .from("links")
    .select(
      "id, workspace_id, can_download, apply_watermark, email_verification, nda_gate, dynamic_watermark_email, dynamic_watermark_ip, dynamic_watermark_datetime, watermark_id, open_once, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();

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
  const alcActive = await isLinkAlcActive(supabase, linkId);
  const requiresVerifiedEmail = Boolean(
    link.email_verification ||
    link.nda_gate ||
    allowlistStatus.isActive ||
    alcActive ||
    (link.apply_watermark && link.dynamic_watermark_email),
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

  // NDA (Sprint 3): the same step as `download` — a signature with a ready
  // PDF for this link and the verified email, checked on every request.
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

  // Room status (Sprint 3): a disabled room returns no merged PDF.
  const roomUnavailable = await refuseUnavailableRoom(
    supabase,
    dataRoomId,
    link.workspace_id,
  );
  if (roomUnavailable) return roomUnavailable;

  // The room's whole file list: a merged PDF is never built from part of
  // it, and MAX_MERGE_DOCS counts every file it would take.
  const roomDocuments = await loadWholeLists(
    fetchAllRows<DocumentRecord>((from, to) =>
      supabase
        .from("documents")
        .select(
          "id, title, file_type, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id",
        )
        .eq("data_room_id", dataRoomId)
        .eq("workspace_id", link.workspace_id)
        .order("id", { ascending: true })
        .range(from, to),
    ),
    ROOM_LIST_FAILED_MESSAGE,
  );

  if (!roomDocuments.ok) {
    console.error("[Public Download Merged] Room files did not load in full", {
      linkId,
      dataRoomId,
      reason: roomDocuments.error.reason,
      cause: roomDocuments.error.cause,
    });
    return NextResponse.json(roomDocuments.failure.body, {
      status: roomDocuments.failure.status,
    });
  }

  let documents = roomDocuments.lists
    .filter((d) => d.id && d.storage_path)
    .sort((a, b) => (a.title || "").localeCompare(b.title || ""));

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
      console.error("[Public Download Merged] Failed to evaluate ALC", {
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

    // Folder rules are judged on the room's whole folder tree.
    const alcFolders = await loadWholeLists(
      fetchAllRows((from, to) =>
        supabase
          .from("folders")
          .select("id, parent_folder_id")
          .eq("data_room_id", dataRoomId)
          .order("id", { ascending: true })
          .range(from, to),
      ),
      ROOM_LIST_FAILED_MESSAGE,
    );

    if (!alcFolders.ok) {
      console.error(
        "[Public Download Merged] Folders for ALC did not load in full",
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

    const filtered = filterDataRoomContentByAlc({
      folders: alcFolders.lists,
      documents,
      roomAllowed: alcSeeds.roomAllowed,
      allowedFolderSeedIds: alcSeeds.allowedFolderSeedIds,
      allowedDocumentSeedIds: alcSeeds.allowedDocumentSeedIds,
    });

    documents = (filtered.filteredDocuments ?? []) as DocumentRecord[];
  }

  return {
    allowed: true,
    link,
    documents,
    viewer: {
      resourceType,
      resourceId,
      accessCookieName,
      emailCookieName,
      verifiedEmail,
    },
  };
};
