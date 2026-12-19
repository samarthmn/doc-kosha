import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { verifyCookie } from "@/server/cookieHelper";
import { getOrCreateAnonymousUserId } from "@/server/analyticsCookieHelper";
import { signLinkAccessCookie } from "@/server/linkAccessCookie";
import { resolveCountryFromHeaders } from "@/modules/advanced-analytics/server/requestMetadata";
import { PublicSubmissionKind } from "@/lib/analytics/publicSubmissions";
import {
  getAccessCookieKey,
  getVersionCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import {
  PublicEventsRequestSchema,
  type PublicEventsRequest,
  ResourceType as ResourceTypeSchema,
} from "@/lib/validators/events";
import type { Database } from "@/types/generated/supabase";
import {
  TrackerEvent,
  TrackerResourceType,
} from "@/lib/analytics/publicTracker";
import {
  isLocalHeadlessAllowed,
  isProbablyBot,
} from "@/server/analyticsBotFilter";
import { clampReportedDurationMs } from "@/lib/analytics/reportedDuration";
import {
  getOrCreateVisitViewerId,
  hashViewerKey,
  recordVisitActivity,
} from "@/modules/view-alerts/server/visits";
import {
  submitPublicFeedback,
  type SubmitPublicFeedbackResult,
} from "@/modules/feedback/server/submitFeedback";
import type { RouteGate } from "@/modules/public-links/server/accessDecision";

export type ResourceType = z.infer<typeof ResourceTypeSchema>;

type RequestPayload = PublicEventsRequest;

export interface AccessContext {
  workspaceId: string;
  verifiedEmail: string | null;
  collectEmailForAnalytics: boolean;
  /** The link's "Allow feedback" switch. */
  showFeedback: boolean;
  /** What the link shares: one file, or a data room. */
  linkResourceType: "document" | "data_room";
  documentFileType?: string | null;
  documentStoragePath?: string | null;
}

export type EventsGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  resourceId: string;
  resourceType: ResourceType;
};

/**
 * What the event or feedback is recorded with, on either path. The link's
 * password hash travels beside the context, not in it: the context is spread
 * into what the event and feedback handlers receive.
 */
export type EventsGateAccess = {
  allowed: true;
  context: AccessContext;
  linkPasswordHash: string | null;
};

export type EventsGate = RouteGate<EventsGateInput, EventsGateAccess>;

type RawEventPayload = Extract<
  RequestPayload,
  { kind: PublicSubmissionKind.Event }
>;

type EventPayload = Omit<RawEventPayload, "workspaceId"> &
  AccessContext & { documentId?: string | null };

type EventResult =
  | {
      success: true;
      isUniqueView: boolean;
      isRevisit: boolean;
    }
  | { success: true; skippedReason?: string };

type RecordEventArgs =
  Database["public"]["Functions"]["record_public_analytics_event_v2"]["Args"];

class InvalidPublicEventError extends Error {
  status: number;
  code: string;

  constructor(message: string, code = "INVALID_EVENT_PAYLOAD", status = 400) {
    super(message);
    this.name = "InvalidPublicEventError";
    this.status = status;
    this.code = code;
  }
}

const REQUIRED_RPC_ARG_KEYS = [
  "p_workspace_id",
  "p_link_id",
  "p_resource_type",
  "p_resource_id",
  "p_document_id",
  "p_viewer_key",
  "p_viewer_email",
  "p_anonymous_user_id",
  "p_session_id",
  "p_event",
  "p_page_number",
  "p_duration_ms",
  "p_section_offset",
  "p_content_path",
] as const satisfies ReadonlyArray<keyof RecordEventArgs>;

const ensureRecordEventArgsShape = (args: RecordEventArgs): RecordEventArgs => {
  for (const key of REQUIRED_RPC_ARG_KEYS) {
    const value = args[key];
    if (value === undefined) {
      throw new InvalidPublicEventError(`Missing analytics argument: ${key}`);
    }
  }

  if (
    args.p_resource_type !== TrackerResourceType.DataRoom &&
    !args.p_document_id
  ) {
    throw new InvalidPublicEventError(
      "Document analytics events must include a document ID.",
    );
  }

  return args;
};

type VersionCookiePayload = { contentPath: string; exp: number };

async function handleEvent(
  supabase: ReturnType<typeof createSupabaseServiceClient>,
  payload: EventPayload,
  req: NextRequest,
): Promise<EventResult> {
  const trackerResourceType = (payload.resourceType ??
    TrackerResourceType.Document) as TrackerResourceType;

  const anonymousUserId = await getOrCreateAnonymousUserId({
    resourceType: trackerResourceType,
    resourceId: payload.resourceId,
    linkId: payload.linkId,
  });

  const shouldStoreEmail =
    Boolean(payload.collectEmailForAnalytics) && Boolean(payload.verifiedEmail);
  const normalizedEmail = shouldStoreEmail
    ? (payload.verifiedEmail ?? "").trim().toLowerCase()
    : null;
  const viewerKey = normalizedEmail || anonymousUserId;

  const documentIdForRpc: string = payload.documentId ?? payload.resourceId;

  const sessionId = payload.sessionId ?? "";
  const pageNumber = payload.pageNumber ?? 0;
  // One page_view or section_time report adds at most a minute (only those
  // two events record a duration). Numbers already recorded stay as they are.
  const durationMs = clampReportedDurationMs(payload.durationMs ?? 0);
  const sectionOffset = payload.sectionOffset ?? 0;
  const viewerEmail = normalizedEmail ?? "";

  const contentPath = (() => {
    if (trackerResourceType === TrackerResourceType.DataRoom) {
      return "";
    }
    const cookieName = getVersionCookieKey(
      "document",
      payload.resourceId,
      payload.linkId,
    );
    const cookieValue = req.cookies.get(cookieName)?.value;
    const cookiePayload = cookieValue
      ? verifyCookie<VersionCookiePayload>(cookieValue)
      : null;
    if (cookiePayload?.contentPath && cookiePayload.exp > Date.now()) {
      return cookiePayload.contentPath;
    }
    return payload.documentStoragePath ?? "";
  })();

  const country =
    payload.event === TrackerEvent.View
      ? await resolveCountryFromHeaders(req.headers)
      : null;

  const rpcArgs = {
    p_workspace_id: payload.workspaceId!,
    p_link_id: payload.linkId,
    p_resource_type: trackerResourceType,
    p_resource_id: payload.resourceId,
    p_document_id: documentIdForRpc,
    p_viewer_key: viewerKey,
    p_viewer_email: viewerEmail,
    p_anonymous_user_id: anonymousUserId,
    p_session_id: sessionId,
    p_event: payload.event,
    p_page_number: pageNumber,
    p_duration_ms: durationMs,
    p_section_offset: sectionOffset,
    p_content_path: contentPath,
    p_country_code: country ?? undefined,
  } satisfies RecordEventArgs;

  const validatedRpcArgs = ensureRecordEventArgsShape(
    rpcArgs as RecordEventArgs,
  );

  const { data, error } = await supabase.rpc(
    "record_public_analytics_event_v2",
    validatedRpcArgs,
  );

  if (error) {
    throw new Error("Failed to record event");
  }

  // The visit behind this event (link + session). The server emails its view
  // alert once the visit goes quiet; a failure here never fails the event.
  try {
    // The visit's viewer, used only for the one-alert-per-viewer-per-hour
    // limit: the verified email when the link collects it, otherwise an id
    // scoped to the link, so a room's page and its files share it. The
    // analytics viewer ids above stay as they are.
    const visitViewerKey =
      normalizedEmail ||
      (await getOrCreateVisitViewerId({ linkId: payload.linkId, sessionId }));
    await recordVisitActivity({
      workspaceId: payload.workspaceId,
      linkId: payload.linkId,
      resourceType: payload.linkResourceType,
      sessionId,
      viewerKeyHash: hashViewerKey(visitViewerKey),
      viewerEmail: normalizedEmail,
      // Only document events were checked against the link; a room event's
      // documentId is the browser's word, so it never names a file opened.
      documentId:
        trackerResourceType === TrackerResourceType.Document
          ? payload.resourceId
          : null,
      durationMs:
        payload.event === TrackerEvent.PageView ||
        payload.event === TrackerEvent.SectionTime
          ? durationMs
          : 0,
      at: new Date(),
    });
  } catch (visitError) {
    console.error("[public-events] failed to record visit", visitError);
  }

  const result = data?.[0];
  return {
    success: true,
    isUniqueView: Boolean(result?.is_unique_view),
    isRevisit: Boolean(result?.is_revisit),
  };
}

async function handleFeedback(
  supabase: ReturnType<typeof createSupabaseServiceClient>,
  payload: Extract<RequestPayload, { kind: PublicSubmissionKind.Feedback }> &
    AccessContext,
): Promise<SubmitPublicFeedbackResult> {
  // The per-viewer limit knows a verified viewer by their email and anyone
  // else by the anonymous viewer cookie.
  const viewerKey =
    payload.verifiedEmail ??
    (await getOrCreateAnonymousUserId({
      resourceType: payload.resourceType,
      resourceId: payload.resourceId,
      linkId: payload.linkId,
    }));

  return submitPublicFeedback(supabase, {
    workspaceId: payload.workspaceId,
    linkId: payload.linkId,
    resourceType: payload.resourceType,
    resourceId: payload.resourceId,
    submission: payload.submission,
    showFeedback: payload.showFeedback,
    verifiedEmail: payload.verifiedEmail,
    collectEmailForAnalytics: payload.collectEmailForAnalytics,
    viewerKey,
  });
}

const FEEDBACK_REFUSALS: Record<
  Extract<SubmitPublicFeedbackResult, { ok: false }>["code"],
  string
> = {
  FEEDBACK_DISABLED: "Feedback is turned off for this link",
  FEEDBACK_RATE_LIMITED: "Too much feedback; try again later",
};

/** `POST /api/public/events` with the gate stage of either path. */
export const handleEvents = async (
  req: NextRequest,
  gate: EventsGate,
): Promise<Response> => {
  try {
    const body = await req.json();
    const parsed = PublicEventsRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request", code: "INVALID_REQUEST" },
        { status: 400 },
      );
    }

    const payload = parsed.data;
    const supabase = createSupabaseServiceClient();
    const access = await gate({
      req,
      supabase,
      linkId: payload.linkId,
      resourceId: payload.resourceId,
      resourceType: payload.resourceType,
    });
    if (access instanceof Response) return access;
    const context = access.context;

    try {
      if (payload.kind === PublicSubmissionKind.Event) {
        // Bots and headless browsers add no view, time or alert: their events
        // return here, before anything is recorded. Only a local Playwright
        // run may let headless browsers through (never a hosted build), and
        // not for requests that send the strict bot-filter header.
        const allowHeadless = isLocalHeadlessAllowed(req.headers);
        if (isProbablyBot(req.headers, { allowHeadless })) {
          console.info("[Public Events] bot filtered", {
            event: payload.event,
          });
          const cookieResourceType =
            payload.resourceType === TrackerResourceType.DataRoom
              ? TrackerResourceType.DataRoom
              : TrackerResourceType.Document;
          const accessCookieName = getAccessCookieKey(
            cookieResourceType,
            payload.resourceId,
            payload.linkId,
          );
          const refreshedAccess = signLinkAccessCookie({
            resourceType: cookieResourceType as unknown as PublicResourceType,
            resourceId: payload.resourceId,
            linkId: payload.linkId,
            passwordHash: access.linkPasswordHash,
          });
          const response = NextResponse.json({
            success: true,
            skippedReason: "bot",
          });
          response.cookies.set(accessCookieName, refreshedAccess, {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            maxAge: 60 * 60,
            path: "/",
          });
          return response;
        }

        const result = await handleEvent(
          supabase,
          { ...payload, ...context },
          req,
        );
        const cookieResourceType =
          payload.resourceType === TrackerResourceType.DataRoom
            ? TrackerResourceType.DataRoom
            : TrackerResourceType.Document;
        const accessCookieName = getAccessCookieKey(
          cookieResourceType,
          payload.resourceId,
          payload.linkId,
        );
        const refreshedAccess = signLinkAccessCookie({
          resourceType: cookieResourceType as unknown as PublicResourceType,
          resourceId: payload.resourceId,
          linkId: payload.linkId,
          passwordHash: access.linkPasswordHash,
        });
        const response = NextResponse.json(result);
        response.cookies.set(accessCookieName, refreshedAccess, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 60 * 60,
          path: "/",
        });
        return response;
      } else {
        const feedback = await handleFeedback(supabase, {
          ...payload,
          ...context,
        });
        if (!feedback.ok) {
          return NextResponse.json(
            { error: FEEDBACK_REFUSALS[feedback.code], code: feedback.code },
            { status: feedback.status },
          );
        }
      }
    } catch (err) {
      if (err instanceof InvalidPublicEventError) {
        // Log the detailed error server-side, return generic message to client
        console.error("[Public Events] InvalidPublicEventError:", err.message);
        return NextResponse.json(
          { error: "Invalid request", code: err.code },
          { status: err.status },
        );
      }
      console.error("[Public Events] Insert failed", err);
      return NextResponse.json(
        { error: "Failed to record data", code: "INGEST_FAILED" },
        { status: 500 },
      );
    }

    const cookieResourceType =
      payload.resourceType === TrackerResourceType.DataRoom
        ? TrackerResourceType.DataRoom
        : TrackerResourceType.Document;
    const accessCookieName = getAccessCookieKey(
      cookieResourceType,
      payload.resourceId,
      payload.linkId,
    );
    const refreshedAccess = signLinkAccessCookie({
      resourceType: cookieResourceType as unknown as PublicResourceType,
      resourceId: payload.resourceId,
      linkId: payload.linkId,
      passwordHash: access.linkPasswordHash,
    });

    const response = NextResponse.json({ success: true });
    response.cookies.set(accessCookieName, refreshedAccess, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60,
      path: "/",
    });

    return response;
  } catch (err) {
    console.error("[Public Events API] Error", err);
    return NextResponse.json(
      { error: "Server error", code: "SERVER_ERROR" },
      { status: 500 },
    );
  }
};
