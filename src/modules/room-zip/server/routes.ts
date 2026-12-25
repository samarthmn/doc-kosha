import "server-only";

import { randomUUID } from "crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  BACKGROUND_ZIP_MAX_BYTES,
  BACKGROUND_ZIP_MAX_FILES,
} from "@/lib/constants";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { LIST_INCOMPLETE_CODE } from "@/lib/pagedQuery";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  BackgroundJobsDisabledError,
  enqueueJob,
  getJobStatus,
  jobsNow,
  type JobActor,
} from "@/server/jobs";
import { ROOM_ZIP_JOB_TYPE, type RoomZipPayload } from "@/server/jobs/roomZip";
import {
  findLatestRoomZipRecord,
  getRoomZipRecord,
  startRoomZipRecordRun,
  type RoomZipRecord,
  type RoomZipRecordRequester,
} from "@/server/jobs/roomZipRecords";
import { linkPasswordStamp } from "@/server/linkAccessCookie";
import {
  deleteRoomZipRunObjects,
  headRoomZipArchive,
  presignRoomZipArchive,
} from "@/server/storage";
import {
  evaluateWorkspaceBandwidthLimit,
  trackWorkspaceBandwidth,
} from "@/server/workspaceUsage";
import { getPublicMessages } from "@/modules/public-links/i18n";
import {
  decidePublicLinkAccess,
  type RoomLinkPermissions,
} from "@/modules/public-links/server/accessDecision";
import {
  linkWatermarkNeedsViewerIp,
  memberRoomAccess,
  newRoomZipRequesterToken,
  readRoomZipRequesterToken,
  ROOM_ZIP_REQUESTER_COOKIE_TTL_SECONDS,
  roomZipAccessFingerprint,
  roomZipRequesterCookieName,
  roomZipViewerEmailKey,
  roomZipViewerKey,
  type RoomZipWatermarkSettings,
} from "@/modules/room-zip/server/access";
import { loadRoomZipSelection } from "@/modules/room-zip/server/selection";
import {
  currentRoomZipWatermarkDigest,
  RoomZipWatermarkUnavailableError,
} from "@/modules/room-zip/server/watermark";
import { roomZipJobView } from "@/modules/room-zip/server/view";
import {
  ROOM_ZIP_REFUSAL_CODES,
  type RoomZipFileResponse,
  type RoomZipJobResponse,
  type RoomZipScope,
} from "@/modules/room-zip/types";

/**
 * The background room ZIP routes (Sprint 3, task 16), for members
 * (`/api/data-rooms/room-zip/*`) and link viewers
 * (`/api/public/links/room-zip/*`): request, status and file. Every call
 * repeats the requester's access check; status and file answer only the
 * requester who asked (a link viewer: the same browser and the same verified
 * email). The file route also hands a ready archive out only while it still
 * matches the requester's current access (`roomZipAccessFingerprint`):
 * otherwise 409 `ROOM_ZIP_OUT_OF_DATE`, and asking again prepares a new one.
 */

// English answers. Viewers get the same refusals by `code` and read the
// translated text from `roomZip.*` in the public messages.
const EN = getPublicMessages("en").roomZip;

const uuid = z.string().uuid();

const requestBody = z.object({
  dataRoomId: uuid,
  scope: z.enum(["room", "folder"]),
  folderId: uuid.nullable().optional(),
});
const statusBody = z.object({ dataRoomId: uuid, jobId: uuid.optional() });
const fileBody = z.object({ dataRoomId: uuid, jobId: uuid });
const linkPart = z.object({ linkId: uuid });

const parseBody = async <T extends z.ZodTypeAny>(
  req: NextRequest,
  schema: T,
): Promise<z.infer<T> | null> => {
  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
};

const json = (body: Record<string, unknown>, status: number) =>
  NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });

const invalidRequest = () => json({ error: "Invalid request" }, 400);
const notFound = () =>
  json({ error: "Not found", code: ROOM_ZIP_REFUSAL_CODES.notFound }, 404);
const backgroundUnavailable = () =>
  json(
    {
      error: EN.backgroundUnavailable,
      code: ROOM_ZIP_REFUSAL_CODES.backgroundUnavailable,
    },
    503,
  );

// --- Request ---------------------------------------------------------------

/** The link settings a required watermark is resolved from. */
type RoomZipWatermarkLink = RoomZipWatermarkSettings & { workspace_id: string };

type Selected =
  | { ok: true; totalFiles: number; fingerprint: string }
  | { ok: false; response: Response };

/** The selection and both ceilings, checked before any job is made. */
const selectWithinCeilings = async (params: {
  workspaceId: string;
  dataRoomId: string;
  roomName: string | null;
  scope: RoomZipScope;
  folderId: string | null;
  permissions: RoomLinkPermissions;
  /** The link's watermark settings (members: null). */
  watermark: RoomZipWatermarkLink | null;
  verifiedEmail: string | null;
}): Promise<Selected> => {
  const result = await loadRoomZipSelection({
    supabase: createSupabaseServiceClient(),
    workspaceId: params.workspaceId,
    dataRoomId: params.dataRoomId,
    roomName: params.roomName,
    scope: params.scope,
    folderId: params.folderId,
    permissions: params.permissions,
    applyWatermark: Boolean(params.watermark?.apply_watermark),
  });
  if (!result.ok) {
    switch (result.reason) {
      case "folder_not_found":
        return {
          ok: false,
          response: json({ error: "Folder not found" }, 404),
        };
      case "too_many_files":
        return { ok: false, response: tooManyFiles() };
      case "unavailable":
        console.error("[room-zip] room lists did not load", {
          dataRoomId: params.dataRoomId,
          reason: result.detail,
        });
        return {
          ok: false,
          response: json(
            {
              error: "This room's files couldn't load.",
              code: LIST_INCOMPLETE_CODE,
            },
            503,
          ),
        };
    }
  }
  const { entries, estimatedBytes } = result.selection;
  if (entries.length === 0) {
    return {
      ok: false,
      response: json(
        {
          error: "No documents in the selected scope",
          code: ROOM_ZIP_REFUSAL_CODES.noDocuments,
        },
        404,
      ),
    };
  }
  // Exactly at a ceiling is allowed; one more is refused.
  if (entries.length > BACKGROUND_ZIP_MAX_FILES) {
    return { ok: false, response: tooManyFiles() };
  }
  if (estimatedBytes > BACKGROUND_ZIP_MAX_BYTES) {
    return {
      ok: false,
      response: json(
        {
          error: EN.tooManyBytes(BACKGROUND_ZIP_MAX_BYTES),
          code: ROOM_ZIP_REFUSAL_CODES.tooManyBytes,
          maxBytes: BACKGROUND_ZIP_MAX_BYTES,
        },
        413,
      ),
    };
  }
  const watermarkDigest = await watermarkDigestOrUnavailable({
    link: params.watermark,
    verifiedEmail: params.verifiedEmail,
  });
  if (!watermarkDigest.ok) {
    return { ok: false, response: watermarkDigest.response };
  }
  return {
    ok: true,
    totalFiles: entries.length,
    fingerprint: roomZipAccessFingerprint({
      scope: params.scope,
      folderId: params.folderId,
      entries,
      watermark: params.watermark,
      watermarkDigest: watermarkDigest.digest,
    }),
  };
};

/**
 * The required watermark's digest as it would be drawn now, or a 503 when
 * the workspace branding cannot be read: an unreadable branding is never
 * taken for "no branding", so no archive is reused or handed out on it.
 */
const watermarkDigestOrUnavailable = async (params: {
  link: RoomZipWatermarkLink | null;
  verifiedEmail: string | null;
}): Promise<
  { ok: true; digest: string | null } | { ok: false; response: Response }
> => {
  try {
    return {
      ok: true,
      digest: await currentRoomZipWatermarkDigest({
        supabase: createSupabaseServiceClient(),
        link: params.link,
        verifiedEmail: params.verifiedEmail,
      }),
    };
  } catch (error) {
    if (!(error instanceof RoomZipWatermarkUnavailableError)) throw error;
    return {
      ok: false,
      response: json(
        { error: "The watermark settings couldn't load. Try again." },
        503,
      ),
    };
  }
};

const tooManyFiles = () =>
  json(
    {
      error: EN.tooManyFiles(BACKGROUND_ZIP_MAX_FILES),
      code: ROOM_ZIP_REFUSAL_CODES.tooManyFiles,
      maxFiles: BACKGROUND_ZIP_MAX_FILES,
    },
    413,
  );

const idempotencyKeyFor = (
  requester: RoomZipRecordRequester,
  dataRoomId: string,
  scope: RoomZipScope,
  folderId: string | null,
): string => {
  const who =
    requester.kind === "member"
      ? `member:${requester.userId}`
      : `link:${requester.linkId}:${requester.viewerKey}`;
  return `room-zip:${who}:${dataRoomId}:${scope}:${folderId ?? "all"}`;
};

const actorFor = (requester: RoomZipRecordRequester): JobActor =>
  requester.kind === "member"
    ? { type: "member", userId: requester.userId }
    : {
        type: "viewer",
        linkId: requester.linkId,
        viewerKey: requester.viewerKey,
      };

const isExpired = (record: RoomZipRecord | null, now: Date): boolean =>
  !record ||
  record.status !== "ready" ||
  !record.expires_at ||
  new Date(record.expires_at) <= now;

/** The requester as the job's payload names it (ids and the browser key). */
const payloadRequester = (
  requester: RoomZipRecordRequester,
): RoomZipPayload["requester"] =>
  requester.kind === "member"
    ? { kind: "member", userId: requester.userId }
    : {
        kind: "link",
        linkId: requester.linkId,
        viewerKey: requester.viewerKey,
      };

/**
 * Starts the requester's job for this selection, or returns the one that
 * is already being prepared or ready. A failed or expired one starts again,
 * and so does a ready one made for another verified email in this browser or
 * that no longer matches the requester's access (`fingerprint`); its archive
 * is deleted first. Null while another verified email's job of this browser
 * is still being prepared.
 */
const startJob = async (params: {
  requester: RoomZipRecordRequester;
  workspaceId: string;
  dataRoomId: string;
  scope: RoomZipScope;
  folderId: string | null;
  totalFiles: number;
  fingerprint: string;
  viewerEmail: string | null;
  linkPasswordStamp: string | null;
  audience: "member" | "viewer";
}): Promise<RoomZipJobResponse | null> => {
  const folderId = params.scope === "folder" ? params.folderId : null;
  const payload: RoomZipPayload = {
    runId: randomUUID(),
    workspaceId: params.workspaceId,
    dataRoomId: params.dataRoomId,
    scope: params.scope,
    folderId,
    requester: payloadRequester(params.requester),
    requestedAt: new Date().toISOString(),
  };
  const enqueueInput = {
    type: ROOM_ZIP_JOB_TYPE,
    workspaceId: params.workspaceId,
    payload,
    actor: actorFor(params.requester),
    idempotencyKey: idempotencyKeyFor(
      params.requester,
      params.dataRoomId,
      params.scope,
      folderId,
    ),
  };
  let result = await enqueueJob(enqueueInput);
  if (!result.created) {
    const existing = await getRoomZipRecord(result.id);
    const now = await jobsNow();
    // The job key names the browser; the record also names the verified
    // email it was made for.
    const sameViewer =
      params.requester.kind === "member" ||
      existing?.viewer_email_key === params.requester.viewerEmailKey;
    const outOfDate =
      result.status === "succeeded" &&
      existing !== null &&
      !isExpired(existing, now) &&
      (!sameViewer || existing.access_fingerprint !== params.fingerprint);
    if (outOfDate && existing) {
      // The ready archive no longer matches this access: never kept for it.
      const deleted = await deleteRoomZipRunObjects(
        existing.workspace_id,
        existing.job_id,
        existing.run_id,
      );
      if (!deleted.ok) {
        console.warn("[room-zip] an out-of-date archive was not deleted", {
          jobId: existing.job_id,
          status: deleted.status,
        });
      }
    }
    if (
      result.status === "dead" ||
      (result.status === "succeeded" && isExpired(existing, now)) ||
      outOfDate
    ) {
      result = await enqueueJob({ ...enqueueInput, restartFinished: true });
    } else if (!sameViewer) {
      return null;
    }
  }
  if (result.created || result.restarted) {
    await startRoomZipRecordRun({
      jobId: result.id,
      workspaceId: params.workspaceId,
      dataRoomId: params.dataRoomId,
      scope: params.scope,
      folderId,
      requester: params.requester,
      viewerEmail: params.viewerEmail,
      linkPasswordStamp: params.linkPasswordStamp,
      runId: payload.runId,
      totalFiles: params.totalFiles,
    });
  }
  return viewFor(result.id, params.audience);
};

const viewFor = async (
  jobId: string,
  audience: "member" | "viewer",
  known?: RoomZipRecord,
): Promise<RoomZipJobResponse> => {
  const record = known ?? (await getRoomZipRecord(jobId));
  if (!record) return { job: null };
  const [job, now] = await Promise.all([getJobStatus(jobId), jobsNow()]);
  return { job: roomZipJobView({ record, job, now, audience }) };
};

/** The record, if it belongs to this requester and room. */
const ownedRecord = async (params: {
  jobId: string;
  dataRoomId: string;
  requester: RoomZipRecordRequester;
}): Promise<RoomZipRecord | null> => {
  const record = await getRoomZipRecord(params.jobId);
  if (!record || record.data_room_id !== params.dataRoomId) return null;
  if (params.requester.kind === "member") {
    return record.requester_kind === "member" &&
      record.requester_user_id === params.requester.userId
      ? record
      : null;
  }
  // The verified email the viewer asked with must be the current one. Once
  // a failed or expired archive drops its key, only its state is left to see.
  const sameEmail = record.viewer_email_key
    ? record.viewer_email_key === params.requester.viewerEmailKey
    : record.status === "failed" || record.status === "expired";
  return record.requester_kind === "link" &&
    record.link_id === params.requester.linkId &&
    record.viewer_key === params.requester.viewerKey &&
    sameEmail
    ? record
    : null;
};

/** Another verified email's ZIP is still being prepared in this browser. */
const anotherViewersZip = () =>
  json(
    {
      error: "Another ZIP is being prepared in this browser. Try again later.",
      code: ROOM_ZIP_REFUSAL_CODES.notReady,
    },
    409,
  );

const outOfDateResponse = () =>
  json({ error: EN.outOfDate, code: ROOM_ZIP_REFUSAL_CODES.outOfDate }, 409);

/**
 * Null when the ready archive still holds exactly what the requester's
 * current access gives (same scope, same files and versions, same required
 * watermark); otherwise the refusal.
 */
const archiveStillMatches = async (
  record: RoomZipRecord,
  access: {
    permissions: RoomLinkPermissions;
    watermark: RoomZipWatermarkLink | null;
    verifiedEmail: string | null;
  },
): Promise<Response | null> => {
  if (!record.access_fingerprint) return outOfDateResponse();
  const result = await loadRoomZipSelection({
    supabase: createSupabaseServiceClient(),
    workspaceId: record.workspace_id,
    dataRoomId: record.data_room_id,
    roomName: null,
    scope: record.scope,
    folderId: record.folder_id,
    permissions: access.permissions,
    applyWatermark: Boolean(access.watermark?.apply_watermark),
  });
  if (!result.ok) {
    if (result.reason !== "unavailable") return outOfDateResponse();
    console.error("[room-zip] room lists did not load for a ready archive", {
      jobId: record.job_id,
      reason: result.detail,
    });
    return json(
      { error: "This room's files couldn't load.", code: LIST_INCOMPLETE_CODE },
      503,
    );
  }
  // The watermark as it would be drawn now: an in-place template edit makes
  // the archive out of date, and unreadable branding refuses (503).
  const watermarkDigest = await watermarkDigestOrUnavailable({
    link: access.watermark,
    verifiedEmail: access.verifiedEmail,
  });
  if (!watermarkDigest.ok) return watermarkDigest.response;
  const current = roomZipAccessFingerprint({
    scope: record.scope,
    folderId: record.folder_id,
    entries: result.selection.entries,
    watermark: access.watermark,
    watermarkDigest: watermarkDigest.digest,
  });
  return current === record.access_fingerprint ? null : outOfDateResponse();
};

/**
 * A ready archive's download URL, or the refusal. `stillMatches` runs once
 * the archive is known to be ready and not expired, before any URL is made.
 */
const archiveUrl = async (
  record: RoomZipRecord,
  stillMatches: () => Promise<Response | null>,
): Promise<
  | { ok: true; url: string; fileName: string; sizeBytes: number }
  | { ok: false; response: Response }
> => {
  const job = await getJobStatus(record.job_id);
  const now = await jobsNow();
  if (job?.status !== "succeeded" || record.status === "preparing") {
    return {
      ok: false,
      response: json(
        {
          error: "The ZIP isn't ready yet",
          code: ROOM_ZIP_REFUSAL_CODES.notReady,
        },
        409,
      ),
    };
  }
  if (isExpired(record, now) || !record.storage_key) {
    return {
      ok: false,
      response: json(
        { error: EN.expired, code: ROOM_ZIP_REFUSAL_CODES.expired },
        410,
      ),
    };
  }
  const refused = await stillMatches();
  if (refused) return { ok: false, response: refused };
  const head = await headRoomZipArchive(record.storage_key);
  if (!head.ok) {
    return {
      ok: false,
      response:
        head.status === 404
          ? json(
              { error: EN.expired, code: ROOM_ZIP_REFUSAL_CODES.expired },
              410,
            )
          : json({ error: "File storage is unavailable" }, 503),
    };
  }
  const fileName = record.archive_name ?? "data-room.zip";
  const url = await presignRoomZipArchive(record.storage_key, fileName);
  return {
    ok: true,
    url,
    fileName,
    sizeBytes: head.byteLength ?? record.size_bytes ?? 0,
  };
};

const guard = async (
  label: string,
  run: () => Promise<Response>,
): Promise<Response> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof BackgroundJobsDisabledError) {
      return backgroundUnavailable();
    }
    console.error(`[room-zip] ${label} failed`, error);
    return json({ error: "Server error" }, 500);
  }
};

// --- Members ---------------------------------------------------------------

type MemberContext =
  | {
      ok: true;
      userId: string;
      room: { id: string; name: string | null; workspace_id: string };
    }
  | { ok: false; response: Response };

/** The signed-in member and the room, read under their own access (RLS). */
const memberContext = async (dataRoomId: string): Promise<MemberContext> => {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, response: json({ error: "Unauthorized" }, 401) };
  }
  const { data: room, error } = await supabase
    .from("data_rooms")
    .select("id, name, workspace_id")
    .eq("id", dataRoomId)
    .maybeSingle();
  if (error || !room) {
    return {
      ok: false,
      response: json({ error: "Data room not found" }, 404),
    };
  }
  return { ok: true, userId: user.id, room };
};

/** `POST /api/data-rooms/room-zip/request` */
export const handleMemberRoomZipRequest = (req: NextRequest) =>
  guard("member request", async () => {
    const body = await parseBody(req, requestBody);
    if (!body || (body.scope === "folder" && !body.folderId)) {
      return invalidRequest();
    }
    const member = await memberContext(body.dataRoomId);
    if (!member.ok) return member.response;
    if (!backgroundJobsEnabled()) return backgroundUnavailable();

    const folderId = body.scope === "folder" ? (body.folderId ?? null) : null;
    const selected = await selectWithinCeilings({
      workspaceId: member.room.workspace_id,
      dataRoomId: member.room.id,
      roomName: member.room.name,
      scope: body.scope,
      folderId,
      permissions: { restricted: false },
      watermark: null,
      verifiedEmail: null,
    });
    if (!selected.ok) return selected.response;

    const response = await startJob({
      requester: { kind: "member", userId: member.userId },
      workspaceId: member.room.workspace_id,
      dataRoomId: member.room.id,
      scope: body.scope,
      folderId,
      totalFiles: selected.totalFiles,
      fingerprint: selected.fingerprint,
      viewerEmail: null,
      linkPasswordStamp: null,
      audience: "member",
    });
    return response ? json(response, 202) : anotherViewersZip();
  });

/** `POST /api/data-rooms/room-zip/status` */
export const handleMemberRoomZipStatus = (req: NextRequest) =>
  guard("member status", async () => {
    const body = await parseBody(req, statusBody);
    if (!body) return invalidRequest();
    const member = await memberContext(body.dataRoomId);
    if (!member.ok) return member.response;
    const requester = { kind: "member" as const, userId: member.userId };
    const record = body.jobId
      ? await ownedRecord({
          jobId: body.jobId,
          dataRoomId: member.room.id,
          requester,
        })
      : await findLatestRoomZipRecord({
          requester,
          dataRoomId: member.room.id,
        });
    if (!record) return body.jobId ? notFound() : json({ job: null }, 200);
    return json(await viewFor(record.job_id, "member", record), 200);
  });

/** `POST /api/data-rooms/room-zip/file` */
export const handleMemberRoomZipFile = (req: NextRequest) =>
  guard("member file", async () => {
    const body = await parseBody(req, fileBody);
    if (!body) return invalidRequest();
    const member = await memberContext(body.dataRoomId);
    if (!member.ok) return member.response;
    const record = await ownedRecord({
      jobId: body.jobId,
      dataRoomId: member.room.id,
      requester: { kind: "member", userId: member.userId },
    });
    if (!record) return notFound();
    const archive = await archiveUrl(record, async () => {
      // The member's room access, as every step of the job checks it.
      const access = await memberRoomAccess({
        userId: member.userId,
        workspaceId: member.room.workspace_id,
        dataRoomId: member.room.id,
      });
      if (access === "unavailable") {
        return json({ error: "Access could not be checked" }, 503);
      }
      if (access === "denied") {
        return json({ error: EN.accessLost }, 403);
      }
      return archiveStillMatches(record, {
        permissions: { restricted: false },
        watermark: null,
        verifiedEmail: null,
      });
    });
    if (!archive.ok) return archive.response;
    return json(
      {
        url: archive.url,
        fileName: archive.fileName,
      } satisfies RoomZipFileResponse,
      200,
    );
  });

// --- Link viewers ----------------------------------------------------------

const bandwidthLimitReached = () =>
  json(
    { error: "Bandwidth limit reached", code: "BANDWIDTH_LIMIT_REACHED" },
    403,
  );

const setRequesterCookie = (
  response: NextResponse,
  dataRoomId: string,
  linkId: string,
  token: string,
): void => {
  response.cookies.set(roomZipRequesterCookieName(dataRoomId, linkId), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: ROOM_ZIP_REQUESTER_COOKIE_TTL_SECONDS,
    path: "/",
  });
};

/** `POST /api/public/links/room-zip/request` */
export const handlePublicRoomZipRequest = (req: NextRequest) =>
  guard("viewer request", async () => {
    const body = await parseBody(req, requestBody.merge(linkPart));
    if (!body || (body.scope === "folder" && !body.folderId)) {
      return invalidRequest();
    }
    const decision = await decidePublicLinkAccess<"room-zip.request">({
      operation: "room-zip.request",
      request: req,
      linkId: body.linkId,
      dataRoomId: body.dataRoomId,
    });
    if (!decision.allowed) return decision.response;
    const { link, room, permissions, viewer } = decision;

    if (!backgroundJobsEnabled()) return backgroundUnavailable();
    if (linkWatermarkNeedsViewerIp(link)) {
      return json(
        {
          error: EN.ipWatermarkRefused.description,
          code: ROOM_ZIP_REFUSAL_CODES.ipWatermark,
        },
        409,
      );
    }
    const bandwidth = await evaluateWorkspaceBandwidthLimit(
      link.workspace_id,
      0,
    );
    if (bandwidth.shouldBlock) return bandwidthLimitReached();

    const folderId = body.scope === "folder" ? (body.folderId ?? null) : null;
    const selected = await selectWithinCeilings({
      workspaceId: link.workspace_id,
      dataRoomId: room.id,
      roomName: room.name,
      scope: body.scope,
      folderId,
      permissions,
      watermark: link,
      verifiedEmail: viewer.verifiedEmail,
    });
    if (!selected.ok) return selected.response;

    const token =
      readRoomZipRequesterToken(req, body.dataRoomId, body.linkId) ??
      newRoomZipRequesterToken();
    const result = await startJob({
      requester: {
        kind: "link",
        linkId: body.linkId,
        viewerKey: roomZipViewerKey(body.linkId, token),
        viewerEmailKey: roomZipViewerEmailKey(
          body.linkId,
          viewer.verifiedEmail,
        ),
      },
      workspaceId: link.workspace_id,
      dataRoomId: room.id,
      scope: body.scope,
      folderId,
      totalFiles: selected.totalFiles,
      fingerprint: selected.fingerprint,
      viewerEmail: viewer.verifiedEmail,
      linkPasswordStamp: linkPasswordStamp(link.password_hash),
      audience: "viewer",
    });
    if (!result) return anotherViewersZip();
    const response = json(result, 202);
    setRequesterCookie(response, body.dataRoomId, body.linkId, token);
    return response;
  });

/** `POST /api/public/links/room-zip/status` */
export const handlePublicRoomZipStatus = (req: NextRequest) =>
  guard("viewer status", async () => {
    const body = await parseBody(req, statusBody.merge(linkPart));
    if (!body) return invalidRequest();
    const decision = await decidePublicLinkAccess<"room-zip.status">({
      operation: "room-zip.status",
      request: req,
      linkId: body.linkId,
      dataRoomId: body.dataRoomId,
    });
    if (!decision.allowed) return decision.response;

    const token = readRoomZipRequesterToken(req, body.dataRoomId, body.linkId);
    if (!token) return body.jobId ? notFound() : json({ job: null }, 200);
    const requester = {
      kind: "link" as const,
      linkId: body.linkId,
      viewerKey: roomZipViewerKey(body.linkId, token),
      viewerEmailKey: roomZipViewerEmailKey(
        body.linkId,
        decision.viewer.verifiedEmail,
      ),
    };
    const record = body.jobId
      ? await ownedRecord({
          jobId: body.jobId,
          dataRoomId: body.dataRoomId,
          requester,
        })
      : await findLatestRoomZipRecord({
          requester,
          dataRoomId: body.dataRoomId,
        });
    if (!record) return body.jobId ? notFound() : json({ job: null }, 200);
    return json(await viewFor(record.job_id, "viewer", record), 200);
  });

/** `POST /api/public/links/room-zip/file` */
export const handlePublicRoomZipFile = (req: NextRequest) =>
  guard("viewer file", async () => {
    const body = await parseBody(req, fileBody.merge(linkPart));
    if (!body) return invalidRequest();
    const decision = await decidePublicLinkAccess<"room-zip.file">({
      operation: "room-zip.file",
      request: req,
      linkId: body.linkId,
      dataRoomId: body.dataRoomId,
    });
    if (!decision.allowed) return decision.response;
    const { link, permissions, viewer } = decision;
    if (linkWatermarkNeedsViewerIp(link)) {
      // The watermark now needs the viewer's IP: the archive lacks it.
      return json(
        {
          error: EN.ipWatermarkRefused.description,
          code: ROOM_ZIP_REFUSAL_CODES.ipWatermark,
        },
        409,
      );
    }

    const token = readRoomZipRequesterToken(req, body.dataRoomId, body.linkId);
    if (!token) return notFound();
    const record = await ownedRecord({
      jobId: body.jobId,
      dataRoomId: body.dataRoomId,
      requester: {
        kind: "link",
        linkId: body.linkId,
        viewerKey: roomZipViewerKey(body.linkId, token),
        viewerEmailKey: roomZipViewerEmailKey(
          body.linkId,
          viewer.verifiedEmail,
        ),
      },
    });
    if (!record) return notFound();
    // The access decided above, on this request's own cookies, must still
    // give exactly what the archive holds.
    const archive = await archiveUrl(record, () =>
      archiveStillMatches(record, {
        permissions,
        watermark: link,
        verifiedEmail: viewer.verifiedEmail,
      }),
    );
    if (!archive.ok) return archive.response;

    const bandwidth = await evaluateWorkspaceBandwidthLimit(
      link.workspace_id,
      archive.sizeBytes,
    );
    if (bandwidth.shouldBlock) return bandwidthLimitReached();
    await trackWorkspaceBandwidth(link.workspace_id, archive.sizeBytes, 1);
    return json(
      {
        url: archive.url,
        fileName: archive.fileName,
      } satisfies RoomZipFileResponse,
      200,
    );
  });
