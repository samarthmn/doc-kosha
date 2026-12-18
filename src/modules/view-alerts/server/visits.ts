import { createHash, randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  signCookie,
  verifyCookie,
  type CookiePayload,
} from "@/server/cookieHelper";
import { getViewAlertQuietMs } from "../viewAlertPolicy";

const MAX_SESSION_ID_LENGTH = 128;
const VISIT_VIEWER_COOKIE_PREFIX = "dk_visit_viewer";
const VISIT_VIEWER_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * The only viewer identity a visit keeps: the sha256 hex of the visit's
 * viewer key (the normalized email when the link collects it, otherwise the
 * link's visit viewer id below). Never an IP address.
 */
export const hashViewerKey = (viewerKey: string): string =>
  createHash("sha256").update(viewerKey).digest("hex");

type VisitViewerCookiePayload = CookiePayload & { visitViewerId?: unknown };

/** The request's cookies: read one, set one on the response. */
type VisitViewerCookieJar = {
  get(name: string): { value: string } | undefined;
  set(
    name: string,
    value: string,
    options: {
      httpOnly: boolean;
      secure: boolean;
      sameSite: "lax";
      maxAge: number;
      path: string;
    },
  ): unknown;
};

/**
 * The viewer a link's visits belong to, used only for the alert limit of one
 * per viewer per link per hour (analytics keep their own viewer ids). It is
 * scoped to the link, so a room's page and every file in the room share it,
 * and kept for a year in a signed, HTTP-only cookie. Without that cookie it
 * comes from the visit's session, so the file and room events a room file
 * sends together on a first visit agree on it.
 */
export const resolveVisitViewerId = (
  jar: VisitViewerCookieJar,
  context: { linkId: string; sessionId: string },
): string => {
  const cookieName = `${VISIT_VIEWER_COOKIE_PREFIX}_${context.linkId}`;
  const existing = jar.get(cookieName);
  const fromCookie = existing
    ? verifyCookie<VisitViewerCookiePayload>(existing.value)?.visitViewerId
    : undefined;
  const sessionId = context.sessionId.trim();
  const visitViewerId =
    typeof fromCookie === "string" && fromCookie
      ? fromCookie
      : sessionId && sessionId.length <= MAX_SESSION_ID_LENGTH
        ? createHash("sha256")
            .update(`visit-viewer:${context.linkId}:${sessionId}`)
            .digest("hex")
        : randomUUID();
  jar.set(
    cookieName,
    signCookie({
      visitViewerId,
      exp: Date.now() + VISIT_VIEWER_COOKIE_MAX_AGE_SECONDS * 1000,
    }),
    {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: VISIT_VIEWER_COOKIE_MAX_AGE_SECONDS,
      path: "/",
    },
  );
  return visitViewerId;
};

/** `resolveVisitViewerId` with the current request's cookies. */
export const getOrCreateVisitViewerId = async (context: {
  linkId: string;
  sessionId: string;
}): Promise<string> => resolveVisitViewerId(await cookies(), context);

/**
 * Records one non-bot event of a visit (a link plus the event's session id).
 * The first event of a visit on a link with email notifications on queues the
 * visit's alert, due one quiet period later. Once that alert has gone out (or
 * was held and the visit went quiet), the session's next event starts a new
 * visit with its own alert. An event without a usable session id is not part
 * of any visit and is ignored.
 */
export async function recordVisitActivity(input: {
  workspaceId: string;
  linkId: string;
  resourceType: "document" | "data_room";
  sessionId: string;
  viewerKeyHash: string;
  /** Null unless the link collects viewer emails. */
  viewerEmail: string | null;
  /** The file this event was for, when it was for one. */
  documentId: string | null;
  durationMs: number;
  at: Date;
}): Promise<void> {
  const sessionId = input.sessionId.trim();
  if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH) {
    return;
  }

  const supabase = createSupabaseServiceClient();
  const alertDueAt = new Date(input.at.getTime() + getViewAlertQuietMs());
  const { error } = await supabase.rpc("record_link_visit_activity", {
    p_workspace_id: input.workspaceId,
    p_link_id: input.linkId,
    p_resource_type: input.resourceType,
    p_session_id: sessionId,
    p_viewer_key_hash: input.viewerKeyHash,
    p_duration_ms: Math.max(0, Math.round(input.durationMs)),
    p_at: input.at.toISOString(),
    p_alert_due_at: alertDueAt.toISOString(),
    p_viewer_email: input.viewerEmail ?? undefined,
    p_document_id: input.documentId ?? undefined,
  });
  if (error) {
    throw error;
  }
}
