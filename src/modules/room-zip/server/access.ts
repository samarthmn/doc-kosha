import "server-only";

import { createHmac, randomBytes } from "crypto";
import { NextRequest } from "next/server";
import { serverEnv } from "@/lib/env";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  getAccessCookieKey,
  getEmailCookieKey,
} from "@/server/cookieConstants";
import { signVerifiedEmailCookie } from "@/server/cookieHelper";
import { signAccessCookiePayload } from "@/server/linkAccessCookie";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import {
  decidePublicLinkAccess,
  type PublicLinkRoomRow,
  type PublicLinkRow,
  type RoomLinkPermissions,
} from "@/modules/public-links/server/accessDecision";
import type { BackgroundZipAvailability } from "@/modules/room-zip/types";

/**
 * Who may see and take a background room ZIP, and the access check every
 * step of the job repeats.
 *
 * - Members: the room access rule of `can_access_data_room` for the member
 *   who asked (an entitled workspace, and the owner, a member with access to
 *   all rooms, or a member of this room).
 * - Link viewers: the shared public-link decision. The routes run it on the
 *   viewer's own cookies. A job step has no request, so it runs the same
 *   decision on a request built from what the job keeps: the link, the
 *   verified email and the password stamp the viewer's access cookie carried
 *   (a keyed digest, not the password). A changed password, a revoked or
 *   expired link, disabled downloads, a disabled room, a removed email, a
 *   missing NDA signature or changed room rules refuse the step.
 */

// --- Requester cookie and viewer key ---------------------------------------

/** How long the requester cookie lasts; longer than an archive is kept. */
export const ROOM_ZIP_REQUESTER_COOKIE_TTL_SECONDS = 7 * 24 * 60 * 60;

const REQUESTER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

/** An HTTP-only cookie per room link; it says which browser asked. */
export const roomZipRequesterCookieName = (
  dataRoomId: string,
  linkId: string,
): string =>
  `dk_rz_data_room_${dataRoomId.trim().toLowerCase()}_${linkId.trim().toLowerCase()}`;

export const readRoomZipRequesterToken = (
  req: NextRequest,
  dataRoomId: string,
  linkId: string,
): string | null => {
  const value = req.cookies.get(
    roomZipRequesterCookieName(dataRoomId, linkId),
  )?.value;
  return value && REQUESTER_TOKEN_PATTERN.test(value) ? value : null;
};

export const newRoomZipRequesterToken = (): string =>
  randomBytes(32).toString("base64url");

/**
 * The non-secret key stored with a viewer's job: a keyed digest of the
 * requester cookie, so the stored value cannot be turned back into the cookie.
 */
export const roomZipViewerKey = (linkId: string, token: string): string =>
  createHmac("sha256", serverEnv.COOKIE_SECRET)
    .update(`room-zip-viewer:${linkId.toLowerCase()}:${token}`)
    .digest("base64url");

/**
 * The non-secret key of the verified email a link viewer asked with (or of
 * having none), bound to the link. Stored with the job instead of the email
 * once the archive is ready, so the archive goes only to the viewer it was
 * made for: another viewer who verifies in the same browser has another
 * key. Kept only on the archive record, never in the job's key or payload.
 */
export const roomZipViewerEmailKey = (
  linkId: string,
  verifiedEmail: string | null,
): string =>
  createHmac("sha256", serverEnv.COOKIE_SECRET)
    .update(
      `room-zip-viewer-email:${linkId.toLowerCase()}:${(verifiedEmail ?? "").trim().toLowerCase()}`,
    )
    .digest("base64url");

// --- Access fingerprint ----------------------------------------------------

/** The link settings that decide how an archive's files are watermarked. */
export type RoomZipWatermarkSettings = {
  apply_watermark: boolean | null;
  watermark_id?: string | null;
  dynamic_watermark_email?: boolean | null;
  dynamic_watermark_datetime?: boolean | null;
};

/**
 * A non-secret keyed digest of what an archive holds under the requester's
 * access: its scope, every file (document id, file version, watermarked or
 * not), the link's required watermark settings and the digest of the
 * watermark as resolved (`roomZipWatermarkDigest`: template content, image,
 * dynamic lines; members: none). The job stores it when it lists the files;
 * the request and file routes compute it again from the requester's current
 * access and reuse or hand out the archive only when both match. (An IP line
 * in the watermark refuses the background ZIP before this, so it is not part
 * of the digest.)
 */
export const roomZipAccessFingerprint = (params: {
  scope: "room" | "folder";
  folderId: string | null;
  entries: readonly {
    documentId: string;
    storagePath: string;
    mode: "raw" | "watermark";
  }[];
  watermark: RoomZipWatermarkSettings | null;
  /** `currentRoomZipWatermarkDigest` for the same link and viewer. */
  watermarkDigest: string | null;
}): string => {
  const watermark = params.watermark?.apply_watermark
    ? {
        id: params.watermark.watermark_id ?? null,
        email: Boolean(params.watermark.dynamic_watermark_email),
        datetime: Boolean(params.watermark.dynamic_watermark_datetime),
        digest: params.watermarkDigest,
      }
    : null;
  const files = params.entries
    .map((entry) => `${entry.documentId}|${entry.mode}|${entry.storagePath}`)
    .sort();
  return createHmac("sha256", serverEnv.COOKIE_SECRET)
    .update(
      JSON.stringify({
        v: 2,
        scope: params.scope,
        folderId: params.scope === "folder" ? params.folderId : null,
        watermark,
        files,
      }),
    )
    .digest("base64url");
};

// --- Watermark rule --------------------------------------------------------

/**
 * True when the link's required watermark includes the viewer's IP address.
 * Such a link gets no background ZIP: the job runs later, and DocKosha never
 * stores IP addresses (owner decision 4). Direct downloads keep working.
 */
export const linkWatermarkNeedsViewerIp = (link: {
  apply_watermark: boolean | null;
  dynamic_watermark_ip?: boolean | null;
}): boolean => Boolean(link.apply_watermark && link.dynamic_watermark_ip);

/** Whether a too-large direct ZIP can be prepared in the background instead. */
export const backgroundZipAvailability = (
  link?: {
    apply_watermark: boolean | null;
    dynamic_watermark_ip?: boolean | null;
  } | null,
): BackgroundZipAvailability => {
  if (!backgroundJobsEnabled()) return "unavailable";
  if (link && linkWatermarkNeedsViewerIp(link)) return "ip_watermark";
  return "available";
};

// --- Members ---------------------------------------------------------------

export type AccessCheck = "allowed" | "denied" | "unavailable";

const VIEWER_OR_EDITOR = ["viewer", "editor"] as const;

/**
 * The member's room access, as `can_access_data_room` decides it for a
 * signed-in member, read with the service role (a job has no session).
 */
export const memberRoomAccess = async (params: {
  userId: string;
  workspaceId: string;
  dataRoomId: string;
}): Promise<AccessCheck> => {
  const supabase = createSupabaseServiceClient();
  try {
    const { data: room, error: roomError } = await supabase
      .from("data_rooms")
      .select("id, workspace_id")
      .eq("id", params.dataRoomId)
      .maybeSingle();
    if (roomError) return "unavailable";
    if (!room || room.workspace_id !== params.workspaceId) return "denied";

    if (!(await hasWorkspaceEntitlement(params.workspaceId))) return "denied";

    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("created_by")
      .eq("id", params.workspaceId)
      .maybeSingle();
    if (workspaceError) return "unavailable";
    if (workspace?.created_by === params.userId) return "allowed";

    const { data: membership, error: membershipError } = await supabase
      .from("workspace_members")
      .select("data_rooms_access_all")
      .eq("workspace_id", params.workspaceId)
      .eq("user_id", params.userId)
      .maybeSingle();
    if (membershipError) return "unavailable";
    if (!membership) return "denied";
    if (
      (VIEWER_OR_EDITOR as readonly string[]).includes(
        membership.data_rooms_access_all,
      )
    ) {
      return "allowed";
    }

    const { data: roomMembership, error: roomMembershipError } = await supabase
      .from("data_room_members")
      .select("access_level")
      .eq("workspace_id", params.workspaceId)
      .eq("data_room_id", params.dataRoomId)
      .eq("user_id", params.userId)
      .maybeSingle();
    if (roomMembershipError) return "unavailable";
    return roomMembership &&
      (VIEWER_OR_EDITOR as readonly string[]).includes(
        roomMembership.access_level,
      )
      ? "allowed"
      : "denied";
  } catch (error) {
    console.error("[room-zip] member access check failed", {
      dataRoomId: params.dataRoomId,
      error,
    });
    return "unavailable";
  }
};

// --- Link viewers in a job step ---------------------------------------------

/** How long the cookies of a step's check request are valid. */
const STEP_COOKIE_TTL_MS = 5 * 60 * 1000;

/**
 * The request a job step runs the shared decision on: the access cookie the
 * viewer held (same link, room and password stamp) and, when the viewer had
 * one, their verified email. Built and used on the server only.
 */
const stepCheckRequest = (params: {
  linkId: string;
  dataRoomId: string;
  viewerEmail: string | null;
  linkPasswordStamp: string | null;
}): NextRequest => {
  const exp = Date.now() + STEP_COOKIE_TTL_MS;
  const access = signAccessCookiePayload({
    resourceType: "data_room",
    resourceId: params.dataRoomId,
    linkId: params.linkId,
    passwordStamp: params.linkPasswordStamp,
    exp,
  });
  const cookies = [
    `${getAccessCookieKey("data_room", params.dataRoomId, params.linkId)}=${access}`,
  ];
  if (params.viewerEmail) {
    const email = signVerifiedEmailCookie({
      email: params.viewerEmail,
      resourceType: "data_room",
      resourceId: params.dataRoomId,
      linkId: params.linkId,
      exp,
    });
    cookies.push(
      `${getEmailCookieKey("data_room", params.dataRoomId, params.linkId)}=${email}`,
    );
  }
  return new NextRequest("http://localhost/api/public/links/room-zip/step", {
    method: "POST",
    headers: { cookie: cookies.join("; ") },
  });
};

export type ViewerStepAccess =
  | {
      ok: true;
      link: PublicLinkRow;
      room: PublicLinkRoomRow;
      permissions: RoomLinkPermissions;
      verifiedEmail: string | null;
    }
  | { ok: false; code: "access_revoked" | "watermark_failed"; retry: false }
  | { ok: false; code: "storage_unavailable"; retry: true };

/** The viewer's access, checked again for one step of their job. */
export const viewerStepAccess = async (params: {
  linkId: string;
  dataRoomId: string;
  viewerEmail: string | null;
  linkPasswordStamp: string | null;
}): Promise<ViewerStepAccess> => {
  const decision = await decidePublicLinkAccess<"room-zip.request">({
    operation: "room-zip.request",
    request: stepCheckRequest(params),
    linkId: params.linkId,
    dataRoomId: params.dataRoomId,
  });
  if (!decision.allowed) {
    // A 503 is a list or rule that could not load: try again later.
    if (decision.status === 503) {
      return { ok: false, code: "storage_unavailable", retry: true };
    }
    return { ok: false, code: "access_revoked", retry: false };
  }
  if (linkWatermarkNeedsViewerIp(decision.link)) {
    // The owner added the viewer's IP to the required watermark meanwhile.
    return { ok: false, code: "watermark_failed", retry: false };
  }
  return {
    ok: true,
    link: decision.link,
    room: decision.room,
    permissions: decision.permissions,
    verifiedEmail: decision.viewer.verifiedEmail,
  };
};
