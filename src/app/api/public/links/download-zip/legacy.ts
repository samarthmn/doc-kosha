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
import {
  fetchAllRows,
  loadWholeLists,
  ROOM_LIST_MAX_ROWS,
} from "@/lib/pagedQuery";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import { refuseUnavailableRoom } from "@/modules/public-links/server/accessDecision";
import type { DocumentRecord, FolderRecord, ZipDownloadGate } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/download-zip`: the route's
 * checks before Sprint 3, plus the room-status and NDA gates. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyZipDownloadGate: ZipDownloadGate = async ({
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

  // Fetch room data
  const { data: room } = await supabase
    .from("data_rooms")
    .select("id, name")
    .eq("id", dataRoomId)
    .maybeSingle();

  if (!room) {
    return NextResponse.json({ error: "Data room not found" }, { status: 404 });
  }

  // Room status (Sprint 3): a disabled room returns no ZIP.
  const roomUnavailable = await refuseUnavailableRoom(
    supabase,
    dataRoomId,
    link.workspace_id,
  );
  if (roomUnavailable) return roomUnavailable;

  // Fetch the room's whole folder and file lists. A ZIP is never built from
  // part of a list: an incomplete list answers with an error instead.
  // Past 20,000 files the route answers "too many files", not an error.
  const roomLists = await loadWholeLists(
    Promise.all([
      fetchAllRows<FolderRecord>(
        (from, to) =>
          supabase
            .from("folders")
            .select("id, name, parent_folder_id")
            .eq("data_room_id", dataRoomId)
            .order("id", { ascending: true })
            .range(from, to),
        { maxRows: ROOM_LIST_MAX_ROWS },
      ),
      fetchAllRows<DocumentRecord>(
        (from, to) =>
          supabase
            .from("documents")
            .select(
              "id, title, file_type, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id",
            )
            .eq("data_room_id", dataRoomId)
            .eq("workspace_id", link.workspace_id)
            .order("id", { ascending: true })
            .range(from, to),
        { maxRows: ROOM_LIST_MAX_ROWS },
      ),
    ]),
    "This room's files couldn't load.",
  );

  if (!roomLists.ok) {
    console.error("[Public ZIP Download] Room list did not load in full", {
      linkId,
      dataRoomId,
      reason: roomLists.error.reason,
      cause: roomLists.error.cause,
    });
    return NextResponse.json(roomLists.failure.body, {
      status: roomLists.failure.status,
    });
  }

  const [folders, documentsUnfiltered] = roomLists.lists;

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
      console.error("[Public ZIP Download] Failed to evaluate ALC", {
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

    const filtered = filterDataRoomContentByAlc({
      folders,
      documents: documentsUnfiltered,
      roomAllowed: alcSeeds.roomAllowed,
      allowedFolderSeedIds: alcSeeds.allowedFolderSeedIds,
      allowedDocumentSeedIds: alcSeeds.allowedDocumentSeedIds,
    });

    // Reassign to filtered content for zip generation.
    folders.splice(
      0,
      folders.length,
      ...(filtered.filteredFolders as FolderRecord[]),
    );
    documentsUnfiltered.splice(
      0,
      documentsUnfiltered.length,
      ...(filtered.filteredDocuments as DocumentRecord[]),
    );
  }

  return {
    allowed: true,
    link,
    room,
    folders,
    documents: documentsUnfiltered,
    viewer: {
      resourceType,
      resourceId,
      accessCookieName,
      emailCookieName,
      verifiedEmail,
    },
  };
};
