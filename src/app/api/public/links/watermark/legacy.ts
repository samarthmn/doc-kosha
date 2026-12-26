import { NextResponse } from "next/server";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  filterDataRoomContentByAlc,
  isAlcSeedEmpty,
  isLinkAlcActive,
} from "@/server/linkAlc";
import { fetchAllRows, loadWholeLists } from "@/lib/pagedQuery";
import {
  documentBelongsToLink,
  refuseUnavailableRoom,
} from "@/modules/public-links/server/accessDecision";
import type { WatermarkGate } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/watermark`: the route's
 * checks before Sprint 3, unchanged, plus the room-status gate. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyWatermarkGate: WatermarkGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
}) => {
  const resourceType: PublicResourceType = dataRoomId
    ? "data_room"
    : "document";
  const resourceId = dataRoomId ?? documentId;
  const resourceColumn = dataRoomId ? "data_room_id" : "document_id";

  const accessCookieName = getAccessCookieKey(resourceType, resourceId, linkId);
  const accessCookieValue = req.cookies.get(accessCookieName)?.value;
  if (!accessCookieValue) {
    return NextResponse.json(
      { error: "Access confirmation required" },
      { status: 401 },
    );
  }

  const { data: linkRow, error: linkError } = await supabase
    .from("links" as never)
    .select(
      "workspace_id, data_room_id, apply_watermark, dynamic_watermark_email, dynamic_watermark_ip, dynamic_watermark_datetime, email_verification, watermark_id, open_once, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();

  const link =
    (linkRow as
      | {
          workspace_id: string;
          data_room_id: string | null;
          apply_watermark: boolean;
          dynamic_watermark_email?: boolean | null;
          dynamic_watermark_ip?: boolean | null;
          dynamic_watermark_datetime?: boolean | null;
          email_verification?: boolean | null;
          watermark_id?: string | null;
          revoked_at: string | null;
          expires_at: string | null;
          open_once: boolean;
          password_hash: string | null;
        }
      | null
      | undefined) ?? null;

  if (
    !isLinkAccessCookieValid(accessCookieValue, {
      resourceType,
      resourceId,
      linkId,
      passwordHash: link?.password_hash ?? null,
    })
  ) {
    return NextResponse.json({ error: "Access expired" }, { status: 401 });
  }

  if (linkError || !link) {
    return NextResponse.json({ apply: false }, { status: 200 });
  }

  const availabilityError = getPublicLinkAvailabilityError(link);
  if (availabilityError) {
    const { status, ...payload } = availabilityError;
    return NextResponse.json(payload, { status });
  }

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json({ apply: false }, { status: 200 });
  }

  // Room status (Sprint 3): a disabled room gets no watermark definition.
  if (dataRoomId) {
    const roomUnavailable = await refuseUnavailableRoom(
      supabase,
      dataRoomId,
      link.workspace_id,
    );
    if (roomUnavailable) return roomUnavailable;
  }

  if (!link.apply_watermark) {
    return NextResponse.json({ apply: false }, { status: 200 });
  }

  const { data: doc } = await supabase
    .from("documents")
    .select("id, workspace_id, data_room_id, folder_id")
    .eq("id", documentId)
    .maybeSingle();
  if (!doc || !documentBelongsToLink(link, doc)) {
    return dataRoomId
      ? NextResponse.json(
          { error: "Document not part of data room" },
          { status: 403 },
        )
      : NextResponse.json({ error: "Document not found" }, { status: 404 });
  }

  if (dataRoomId) {
    const alcActive = await isLinkAlcActive(supabase, linkId);
    if (alcActive) {
      const emailCookieName = getEmailCookieKey(
        resourceType,
        resourceId,
        linkId,
      );
      const emailCookieValue = req.cookies.get(emailCookieName)?.value;
      const emailPayload = emailCookieValue
        ? verifyVerifiedEmailCookie(emailCookieValue, {
            resourceType,
            resourceId,
            linkId,
          })
        : null;

      if (!emailPayload?.email) {
        return NextResponse.json(
          {
            error: "Email verification required",
            code: "EMAIL_OTP_REQUIRED",
          },
          { status: 401 },
        );
      }

      const expirationMs =
        typeof emailPayload.exp === "number"
          ? emailPayload.exp < 1_000_000_000_000
            ? emailPayload.exp * 1000
            : emailPayload.exp
          : null;

      if (expirationMs !== null && expirationMs < Date.now()) {
        return NextResponse.json(
          { error: "Email verification expired", code: "EMAIL_OTP_REQUIRED" },
          { status: 401 },
        );
      }

      const allowlistStatus = await fetchLinkAllowlistStatus(
        supabase,
        linkId,
        emailPayload.email,
      );
      if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
        return NextResponse.json(
          { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
          { status: 403 },
        );
      }

      const alcSeeds = await fetchLinkAlcViewerSeeds(supabase, {
        linkId,
        workspaceId: link.workspace_id,
        viewerEmail: allowlistStatus.normalizedEmail ?? emailPayload.email,
      }).catch((error) => {
        console.error("[public.links.watermark] failed to evaluate ALC", {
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
                .eq("data_room_id", dataRoomId)
                .order("id", { ascending: true })
                .range(from, to),
            ),
            "This room's files couldn't load.",
          );

          if (!alcFolders.ok) {
            console.error(
              "[public.links.watermark] folders for ALC did not load in full",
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
  }

  return { allowed: true, link };
};
