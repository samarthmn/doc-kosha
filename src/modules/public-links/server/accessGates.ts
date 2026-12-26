import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import { normalizeViewerEmail } from "@/server/linkAllowlist";
import type { PublicLanguage } from "@/modules/public-links/types";
import type {
  PublicLinkAccessDenied,
  PublicLinkGateName,
  PublicLinkRoomRow,
  ServiceClient,
} from "./accessDecisionTypes";

/** One step of an operation's gate list: an answer, or null to go on. */
export type Gate<Ctx> = {
  name: PublicLinkGateName;
  run: (
    ctx: Ctx,
  ) => Promise<PublicLinkAccessDenied | null> | PublicLinkAccessDenied | null;
};

/** Runs the gates in order and returns the first answer, or null. */
export const runGates = async <Ctx>(
  ctx: Ctx,
  gates: readonly Gate<Ctx>[],
): Promise<PublicLinkAccessDenied | null> => {
  for (const gate of gates) {
    const denied = await gate.run(ctx);
    if (denied) return denied;
  }
  return null;
};

const readBodyField = (body: unknown, field: "code" | "error") => {
  if (!body || typeof body !== "object") return null;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
};

/** A JSON answer, as the routes answer with `NextResponse.json`. */
export const denyJson = (
  body: Record<string, unknown>,
  status: number,
  init: { headers?: HeadersInit } = {},
): PublicLinkAccessDenied => ({
  allowed: false,
  response: NextResponse.json(body, { status, headers: init.headers }),
  status,
  code: readBodyField(body, "code"),
  error: readBodyField(body, "error"),
});

/** A ready response from a route helper (status and fields given). */
export const denyResponse = (
  response: Response,
  meta: { code: string | null; error: string | null },
): PublicLinkAccessDenied => ({
  allowed: false,
  response,
  status: response.status,
  code: meta.code,
  error: meta.error,
});

/** Adds the link's language to an answer body when the route sends it. */
export const withLanguage = (
  body: Record<string, unknown>,
  publicLanguage: PublicLanguage | undefined,
): Record<string, unknown> =>
  publicLanguage === undefined
    ? body
    : { ...body, public_language: publicLanguage };

export type EmailCookiePayload = NonNullable<
  ReturnType<typeof verifyVerifiedEmailCookie>
>;

/** The verified-email cookie for this scope, checked; null when absent. */
export const readEmailCookiePayload = (
  req: NextRequest,
  resourceType: PublicResourceType,
  resourceId: string,
  linkId: string,
): EmailCookiePayload | null => {
  const value = req.cookies.get(
    getEmailCookieKey(resourceType, resourceId, linkId),
  )?.value;
  return value
    ? verifyVerifiedEmailCookie(value, { resourceType, resourceId, linkId })
    : null;
};

/** The verified email of this scope, normalised; null when absent. */
export const readVerifiedEmail = (
  req: NextRequest,
  resourceType: PublicResourceType,
  resourceId: string,
  linkId: string,
): string | null => {
  const payload = readEmailCookiePayload(req, resourceType, resourceId, linkId);
  return payload?.email ? normalizeViewerEmail(payload.email) : null;
};

/** Whether the request holds this scope's valid access cookie. */
export const hasValidAccessCookie = (
  req: NextRequest,
  resourceType: PublicResourceType,
  resourceId: string,
  linkId: string,
  passwordHash: string | null,
): boolean =>
  isLinkAccessCookieValid(
    req.cookies.get(getAccessCookieKey(resourceType, resourceId, linkId))
      ?.value,
    { resourceType, resourceId, linkId, passwordHash },
  );

/** The NDA signature of this viewer on this link, if any. */
export const findNdaSignature = async (
  supabase: ServiceClient,
  linkId: string,
  email: string,
): Promise<{ id: string; signed_pdf_path: string | null } | null> => {
  const { data, error } = await supabase
    .from("nda_signatures")
    .select("id, signed_pdf_path")
    .eq("link_id", linkId)
    .eq("email", email)
    .maybeSingle();
  if (error) {
    console.error("[public-link-access] NDA signature lookup failed", {
      linkId,
      error,
    });
  }
  return data ?? null;
};

// --- Link and document ------------------------------------------------------

/**
 * Whether a link may serve this document: it is in the link's workspace and,
 * when the link names a room, in that room. `resolve_public_link` applies the
 * same rule in the database.
 */
export const documentBelongsToLink = (
  link: { workspace_id: string; data_room_id: string | null },
  document: { workspace_id: string | null; data_room_id: string | null },
): boolean =>
  document.workspace_id === link.workspace_id &&
  (!link.data_room_id || document.data_room_id === link.data_room_id);

// --- Room status ------------------------------------------------------------
// The answers `resolve` gives for a missing and for a disabled room. Every
// operation that returns bytes, URLs or content gives the same answers, on
// the shared and the legacy path.

export const ROOM_DISABLED_STATUS = 410;
export const ROOM_DISABLED_ERROR = "Link unavailable";
export const ROOM_DISABLED_CODE = "ROOM_DISABLED";
export const ROOM_NOT_FOUND_ERROR = "Data room not found";

export type RoomStatusResult =
  | { ok: true; room: PublicLinkRoomRow }
  | {
      ok: false;
      reason: "missing" | "disabled";
      room: PublicLinkRoomRow | null;
    };

/**
 * The room's status. A lookup that fails counts as a missing room, so an
 * unknown status is never read as "enabled". A room of another workspace is
 * missing too, when the link's workspace is given.
 */
export const loadRoomStatus = async (
  supabase: ServiceClient,
  dataRoomId: string,
  linkWorkspaceId?: string,
): Promise<RoomStatusResult> => {
  const { data: room, error } = await supabase
    .from("data_rooms")
    .select("id, name, workspace_id, is_disabled")
    .eq("id", dataRoomId)
    .maybeSingle();
  if (error) {
    console.error("[public-link-access] Room status lookup failed", {
      dataRoomId,
      error,
    });
  }
  if (
    !room ||
    (linkWorkspaceId !== undefined && room.workspace_id !== linkWorkspaceId)
  ) {
    return { ok: false, reason: "missing", room: null };
  }
  if (room.is_disabled) {
    return { ok: false, reason: "disabled", room };
  }
  return { ok: true, room };
};

export const roomStatusBody = (
  reason: "missing" | "disabled",
  publicLanguage?: PublicLanguage,
): Record<string, unknown> =>
  withLanguage(
    reason === "disabled"
      ? { error: ROOM_DISABLED_ERROR, code: ROOM_DISABLED_CODE }
      : { error: ROOM_NOT_FOUND_ERROR, code: "NOT_FOUND" },
    publicLanguage,
  );

export const roomStatusStatus = (reason: "missing" | "disabled"): number =>
  reason === "disabled" ? ROOM_DISABLED_STATUS : 404;

/**
 * The room-status gate for the legacy paths. It answers like the shared
 * decision: 404 for a missing room, 410 `ROOM_DISABLED` for a disabled one,
 * and null when the room is enabled. A room of another workspace than the
 * link's is missing. A rollback to `legacy` keeps the restriction this way.
 */
export const refuseUnavailableRoom = async (
  supabase: ServiceClient,
  dataRoomId: string,
  linkWorkspaceId: string,
  options: { publicLanguage?: PublicLanguage } = {},
): Promise<NextResponse | null> => {
  const status = await loadRoomStatus(supabase, dataRoomId, linkWorkspaceId);
  if (status.ok) return null;
  return NextResponse.json(
    roomStatusBody(status.reason, options.publicLanguage),
    { status: roomStatusStatus(status.reason) },
  );
};
