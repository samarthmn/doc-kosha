import { randomUUID } from "crypto";
import { z } from "zod";
import {
  BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
  BACKGROUND_ZIP_MAX_BYTES,
  BACKGROUND_ZIP_MAX_FILES,
  BACKGROUND_ZIP_RETENTION_MS,
  BACKGROUND_ZIP_UPLOAD_PART_BYTES,
  DATA_ROOM_STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Json } from "@/types/generated/supabase";
import {
  createResumableZipState,
  isResumableZipState,
  ResumableZipWriter,
  type ResumableZipState,
} from "@/server/resumableZip";
import {
  abortRoomZipArchiveUpload,
  completeRoomZipArchiveUpload,
  deleteRoomZipRunObjects,
  deleteRoomZipScratchObjects,
  downloadObjectStream,
  getObjectByteLength,
  headRoomZipArchive,
  putRoomZipScratch,
  readRoomZipScratch,
  readRoomZipScratchUpTo,
  roomZipArchivePath,
  roomZipScratchPath,
  startRoomZipArchiveUpload,
  uploadRoomZipArchivePart,
} from "@/server/storage";
import { sanitizeFileName } from "@/server/storage/downloadUtils";
import { isWatermarkEligibleDocument } from "@/server/watermarkPolicy";
import { enqueueJob } from "@/server/jobs/enqueue";
import {
  getRoomZipRecord,
  markRoomZipExpired,
  markRoomZipFailed,
  markRoomZipReady,
  saveRoomZipWriterState,
  type RoomZipRecord,
} from "@/server/jobs/roomZipRecords";
import type {
  JobHandler,
  JobStepContext,
  JobStepResult,
} from "@/server/jobs/types";
import {
  isDocumentAllowedForRoomLink,
  loadRoomFolderTree,
  type RoomLinkPermissions,
} from "@/modules/public-links/server/accessDecision";
import {
  memberRoomAccess,
  roomZipAccessFingerprint,
  viewerStepAccess,
} from "@/modules/room-zip/server/access";
import {
  loadRoomZipSelection,
  type RoomZipSelectionEntry,
} from "@/modules/room-zip/server/selection";
import {
  currentRoomZipWatermarkDigest,
  resolveRoomZipWatermark,
  roomZipWatermarkDigest,
  RoomZipWatermarkUnavailableError,
  watermarkedRoomZipFile,
  type RoomZipWatermark,
} from "@/modules/room-zip/server/watermark";

/**
 * `room.zip`: one large room (or folder) as one ZIP, built in short steps.
 *
 * Step 1 lists the files the requester may take (the same rules and nested
 * paths as the direct ZIP), checks the two ceilings, stores the list and
 * starts a multipart upload. Every later step first repeats the requester's
 * access check, then writes files (stored, uncompressed) until its time
 * budget is used, uploads every full part, keeps the rest and the finished
 * files' central-directory records as scratch objects, and saves the writer
 * state. A large file may be paused and resumed mid-way. The last step writes
 * the central directory (ZIP64 where needed) and completes the upload.
 *
 * Any failure fails the whole job and removes everything it wrote: lost
 * access, disabled downloads or room, a missing or changed file, a required
 * watermark that cannot be applied or that differs from the one planned in
 * step 1, or a ceiling crossed while running. The
 * archive is deleted `BACKGROUND_ZIP_RETENTION_MS` after it is ready by a
 * `room.zip.cleanup` job. Step 1 also stores the access fingerprint of the
 * listed files; the file route hands the archive out only while the
 * requester's current access gives the same one.
 *
 * Fencing: the writer state carries a version; a step saves only over the
 * version it started from, so of two workers on one job only one step counts.
 */

export const ROOM_ZIP_JOB_TYPE = "room.zip" as const;
export const ROOM_ZIP_CLEANUP_JOB_TYPE = "room.zip.cleanup" as const;

/** Work time of one step, after which it saves and returns. */
const STEP_WORK_MS = BACKGROUND_JOB_STEP_TIME_BUDGET_MS;
/**
 * The longest a step may run. Above the work time so one watermark or
 * conversion that started inside it can finish.
 */
const STEP_HARD_LIMIT_MS = 120_000;
/** Kept free at the end of a step to upload and save. */
const SAVE_RESERVE_MS = 8_000;
/** How long a step waits for the request route to write the record. */
const RECORD_WAIT_MS = 60_000;
/** Files per stored page of the file list. */
const PLAN_PAGE_SIZE = 500;
/** Documents re-read per query while writing. */
const DOCUMENT_BATCH_SIZE = 100;
/** Size of every archive part but the last. */
const PART_BYTES = BACKGROUND_ZIP_UPLOAD_PART_BYTES;
/** Largest stored page of the file list. */
const PLAN_PAGE_MAX_BYTES = 4 * 1024 * 1024;

// --- Payloads --------------------------------------------------------------

const idSchema = z.string().min(1).max(64);

const requesterSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("member"), userId: idSchema }),
  z.object({
    kind: z.literal("link"),
    linkId: idSchema,
    viewerKey: z.string().min(16).max(128),
  }),
]);

const roomZipPayloadSchema = z.object({
  runId: z.string().uuid(),
  workspaceId: idSchema,
  dataRoomId: idSchema,
  scope: z.enum(["room", "folder"]),
  folderId: idSchema.nullable(),
  requester: requesterSchema,
  requestedAt: z.string().datetime({ offset: true }),
});

export type RoomZipPayload = z.infer<typeof roomZipPayloadSchema>;

/** What the job's progress shows: files written, out of all files. */
export type RoomZipProgress = { done: number; total: number };

const cleanupPayloadSchema = z.object({
  jobId: z.string().uuid(),
  runId: z.string().uuid(),
  workspaceId: z.string().uuid(),
});

type RoomZipCleanupPayload = z.infer<typeof cleanupPayloadSchema>;

// --- Writer state ----------------------------------------------------------

type StoredObject = { path: string; bytes: number };

type WriterState = {
  v: 1;
  runId: string;
  archivePath: string;
  uploadId: string;
  fileName: string;
  total: number;
  /** Next file of the list to start (files before it are finished). */
  nextIndex: number;
  zip: ResumableZipState;
  parts: { partNumber: number; etag: string }[];
  /** Archive bytes after the last full part. */
  pending: StoredObject | null;
  /** Central-directory records of finished files, in order. */
  central: StoredObject[];
  /**
   * `roomZipWatermarkDigest` of the required watermark when the list was
   * made (null: none required). Every step draws exactly this watermark.
   * Missing on a state saved before it existed: watermarked files then fail.
   */
  wm?: string | null;
};

const storedObjectSchema = z.object({
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
});

const writerStateSchema = z.object({
  v: z.literal(1),
  runId: z.string().uuid(),
  archivePath: z.string().min(1),
  uploadId: z.string().min(1),
  fileName: z.string().min(1),
  total: z.number().int().nonnegative(),
  nextIndex: z.number().int().nonnegative(),
  zip: z.custom<ResumableZipState>(isResumableZipState),
  parts: z.array(
    z.object({
      partNumber: z.number().int().positive(),
      etag: z.string().min(1),
    }),
  ),
  pending: storedObjectSchema.nullable(),
  central: z.array(storedObjectSchema),
  wm: z.string().min(1).nullable().optional(),
});

/** A stored state from an earlier run: only what its cleanup needs. */
const earlierRunSchema = z.object({
  runId: z.string().uuid(),
  archivePath: z.string().min(1),
  uploadId: z.string().min(1),
});

const parseWriterState = (value: unknown): WriterState | null => {
  const parsed = writerStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

type PlanEntry = {
  /** Document id. */
  d: string;
  /** Path in the archive. */
  p: string;
  /** `w`: watermarked PDF; `r`: the stored file. */
  m: "r" | "w";
  /** The file version the archive is built from. */
  s: string;
};

const planEntrySchema = z.object({
  d: idSchema,
  p: z.string().min(1),
  m: z.enum(["r", "w"]),
  s: z.string().min(1),
});
const planPageSchema = z.array(planEntrySchema);

// --- Results ---------------------------------------------------------------

type Result = JobStepResult<RoomZipProgress>;

const fail = (code: string): Result => ({ kind: "fail", code });
const retry = (code: string): Result => ({ kind: "retry", code });

/** A failure inside a step that ends it with this result. */
class StepStop extends Error {
  constructor(readonly result: Result) {
    super(result.kind === "fail" || result.kind === "retry" ? result.code : "");
    this.name = "StepStop";
  }
}

const stop = (result: Result): never => {
  throw new StepStop(result);
};

// --- Archive bytes and parts ------------------------------------------------

/**
 * Collects archive bytes and uploads every full part. Parts are all
 * `PART_BYTES` long except the last, so each is above the 5 MiB minimum.
 */
class PartSink {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(
    private readonly parts: { partNumber: number; etag: string }[],
    private readonly upload: (
      partNumber: number,
      body: Buffer,
    ) => Promise<string>,
    pending: Buffer | null,
  ) {
    if (pending && pending.byteLength > 0) this.push(pending);
  }

  push(bytes: Buffer): void {
    if (bytes.byteLength === 0) return;
    this.chunks.push(bytes);
    this.size += bytes.byteLength;
  }

  private take(count: number): Buffer {
    const taken: Buffer[] = [];
    let remaining = count;
    while (remaining > 0) {
      const head = this.chunks[0];
      if (head.byteLength <= remaining) {
        taken.push(head);
        this.chunks.shift();
        remaining -= head.byteLength;
      } else {
        taken.push(head.subarray(0, remaining));
        this.chunks[0] = head.subarray(remaining);
        remaining = 0;
      }
    }
    this.size -= count;
    return taken.length === 1 ? taken[0] : Buffer.concat(taken, count);
  }

  private async uploadNext(count: number): Promise<void> {
    const body = this.take(count);
    const partNumber = this.parts.length + 1;
    const etag = await this.upload(partNumber, body);
    this.parts.push({ partNumber, etag });
  }

  /** Uploads every full part. */
  async flushFull(): Promise<void> {
    while (this.size >= PART_BYTES) await this.uploadNext(PART_BYTES);
  }

  /** Uploads everything; the last part may be short. */
  async flushAll(): Promise<void> {
    await this.flushFull();
    if (this.size > 0) await this.uploadNext(this.size);
  }

  /** The bytes after the last full part, to keep until the next step. */
  rest(): Buffer {
    return this.size === 0 ? Buffer.alloc(0) : this.take(this.size);
  }
}

// --- Access ----------------------------------------------------------------

type StepAccess = {
  roomName: string | null;
  permissions: RoomLinkPermissions;
  link: {
    workspace_id: string;
    apply_watermark: boolean;
    watermark_id: string | null;
    dynamic_watermark_email: boolean | null;
    dynamic_watermark_datetime: boolean | null;
  } | null;
  verifiedEmail: string | null;
};

/** The requester's access, checked again. Stops the step when refused. */
const checkAccess = async (
  payload: RoomZipPayload,
  record: RoomZipRecord,
): Promise<StepAccess> => {
  if (payload.requester.kind === "member") {
    const access = await memberRoomAccess({
      userId: payload.requester.userId,
      workspaceId: payload.workspaceId,
      dataRoomId: payload.dataRoomId,
    });
    if (access === "unavailable") stop(retry("storage_unavailable"));
    if (access === "denied") stop(fail("access_revoked"));
    const { data: room } = await createSupabaseServiceClient()
      .from("data_rooms")
      .select("name")
      .eq("id", payload.dataRoomId)
      .maybeSingle();
    return {
      roomName: room?.name ?? null,
      permissions: { restricted: false },
      link: null,
      verifiedEmail: null,
    };
  }

  const access = await viewerStepAccess({
    linkId: payload.requester.linkId,
    dataRoomId: payload.dataRoomId,
    viewerEmail: record.viewer_email,
    linkPasswordStamp: record.link_password_stamp,
  });
  if (!access.ok)
    return stop(access.retry ? retry(access.code) : fail(access.code));
  if (access.link.workspace_id !== payload.workspaceId) {
    return stop(fail("access_revoked"));
  }
  return {
    roomName: access.room.name,
    permissions: access.permissions,
    link: {
      workspace_id: access.link.workspace_id,
      apply_watermark: Boolean(access.link.apply_watermark),
      watermark_id: access.link.watermark_id ?? null,
      dynamic_watermark_email: access.link.dynamic_watermark_email ?? null,
      dynamic_watermark_datetime:
        (access.link as { dynamic_watermark_datetime?: boolean | null })
          .dynamic_watermark_datetime ?? null,
    },
    verifiedEmail: access.verifiedEmail,
  };
};

// --- Runs ------------------------------------------------------------------

/** Removes everything an earlier or failed run wrote. Never throws. */
const discardRun = async (
  workspaceId: string,
  jobId: string,
  run: { runId: string; archivePath: string; uploadId: string },
): Promise<void> => {
  try {
    const aborted = await abortRoomZipArchiveUpload({
      path: run.archivePath,
      uploadId: run.uploadId,
    });
    if (!aborted.ok && aborted.status !== 404) {
      console.warn("[room-zip] could not abort an archive upload", {
        jobId,
        status: aborted.status,
      });
    }
    const deleted = await deleteRoomZipRunObjects(
      workspaceId,
      jobId,
      run.runId,
    );
    if (!deleted.ok) {
      console.warn("[room-zip] could not delete a run's objects", {
        jobId,
        status: deleted.status,
      });
    }
  } catch (error) {
    console.warn("[room-zip] discarding a run failed", { jobId, error });
  }
};

const planPagePath = (
  payload: RoomZipPayload,
  jobId: string,
  page: number,
): string =>
  roomZipScratchPath(
    payload.workspaceId,
    jobId,
    payload.runId,
    `plan-${String(page).padStart(5, "0")}.json`,
  );

const scratchName = (kind: "pending" | "central"): string =>
  `${kind}-${randomUUID()}.bin`;

const toPlanEntry = (entry: RoomZipSelectionEntry): PlanEntry => ({
  d: entry.documentId,
  p: entry.zipPath,
  m: entry.mode === "watermark" ? "w" : "r",
  s: entry.storagePath,
});

const archiveFileName = (fileName: string): string =>
  sanitizeFileName(fileName.replace(/\.zip$/i, ""), "zip");

/** Step 1: list the files, check the ceilings, store the list, start. */
const planRun = async (
  ctx: JobStepContext<RoomZipPayload, RoomZipProgress>,
  record: RoomZipRecord,
  access: StepAccess,
): Promise<Result> => {
  const { payload, job } = ctx;
  const supabase = createSupabaseServiceClient();
  const selected = await loadRoomZipSelection({
    supabase,
    workspaceId: payload.workspaceId,
    dataRoomId: payload.dataRoomId,
    roomName: access.roomName,
    scope: payload.scope,
    folderId: payload.folderId,
    permissions: access.permissions,
    applyWatermark: Boolean(access.link?.apply_watermark),
  });
  if (!selected.ok) {
    if (selected.reason === "too_many_files") return fail("limit_exceeded");
    if (selected.reason === "folder_not_found") return fail("source_missing");
    return retry("storage_unavailable");
  }
  const { entries, estimatedBytes, fileName } = selected.selection;
  if (entries.length === 0) return fail("source_missing");
  if (
    entries.length > BACKGROUND_ZIP_MAX_FILES ||
    estimatedBytes > BACKGROUND_ZIP_MAX_BYTES
  ) {
    return fail("limit_exceeded");
  }

  // The watermark this run draws, fixed now: every step checks it again.
  // Unreadable branding is never "no branding": try the step again later.
  let watermarkDigest: string | null;
  try {
    watermarkDigest = await currentRoomZipWatermarkDigest({
      supabase,
      link: access.link,
      verifiedEmail: access.verifiedEmail,
    });
  } catch (error) {
    if (error instanceof RoomZipWatermarkUnavailableError) {
      return retry("storage_unavailable");
    }
    throw error;
  }

  const plan = entries.map(toPlanEntry);
  for (let page = 0; page * PLAN_PAGE_SIZE < plan.length; page += 1) {
    const body = Buffer.from(
      JSON.stringify(
        plan.slice(page * PLAN_PAGE_SIZE, (page + 1) * PLAN_PAGE_SIZE),
      ),
      "utf8",
    );
    const stored = await putRoomZipScratch(
      planPagePath(payload, job.id, page),
      body,
      "application/json",
    );
    if (!stored.ok) return retry("storage_unavailable");
  }

  const archivePath = roomZipArchivePath(
    payload.workspaceId,
    job.id,
    payload.runId,
  );
  const started = await startRoomZipArchiveUpload(archivePath);
  if (!started.ok) return retry("storage_unavailable");

  const state: WriterState = {
    v: 1,
    runId: payload.runId,
    archivePath,
    uploadId: started.uploadId,
    fileName: archiveFileName(fileName),
    total: plan.length,
    nextIndex: 0,
    zip: createResumableZipState(),
    parts: [],
    pending: null,
    central: [],
    wm: watermarkDigest,
  };
  const saved = await saveRoomZipWriterState({
    jobId: job.id,
    runId: payload.runId,
    version: record.state_version,
    writerState: state as unknown as Json,
    totalFiles: plan.length,
    // What the archive holds under the access checked in this step; the file
    // route hands the archive out only while the requester's access still
    // gives the same.
    accessFingerprint: roomZipAccessFingerprint({
      scope: payload.scope,
      folderId: payload.folderId,
      entries,
      watermark: access.link,
      watermarkDigest,
    }),
  });
  if (!saved) {
    await abortRoomZipArchiveUpload({
      path: archivePath,
      uploadId: started.uploadId,
    });
    return retry("storage_unavailable");
  }
  return { kind: "continue", progress: { done: 0, total: plan.length } };
};

type DocumentRow = {
  id: string;
  title: string | null;
  file_type: string | null;
  storage_path: string | null;
  converted_storage_path: string | null;
  conversion_status: string | null;
  data_room_id: string | null;
  folder_id: string | null;
};

/** Writes files until the step's time is used, then saves or finishes. */
const writeRun = async (
  ctx: JobStepContext<RoomZipPayload, RoomZipProgress>,
  record: RoomZipRecord,
  access: StepAccess,
  state: WriterState,
  stepStartedAt: number,
): Promise<Result> => {
  const { payload, job } = ctx;
  const supabase = createSupabaseServiceClient();
  const workUntil = Math.min(
    stepStartedAt + STEP_WORK_MS,
    ctx.deadlineAt - SAVE_RESERVE_MS,
  );
  const modifiedAt = new Date(payload.requestedAt);

  // Bytes after the last full part, kept by the previous step.
  let pending: Buffer | null = null;
  if (state.pending) {
    const read = await readRoomZipScratch(
      state.pending.path,
      state.pending.bytes,
    );
    if (!read.ok) return retry("storage_unavailable");
    pending = read.bytes;
  }

  const parts = state.parts.map((part) => ({ ...part }));
  const sink = new PartSink(
    parts,
    async (partNumber, body) => {
      const uploaded = await uploadRoomZipArchivePart({
        path: state.archivePath,
        uploadId: state.uploadId,
        partNumber,
        body,
        signal: ctx.signal,
      });
      if (!uploaded.ok) {
        console.error("[room-zip] part upload failed", {
          jobId: job.id,
          partNumber,
          status: uploaded.status,
        });
        return stop(retry("storage_unavailable"));
      }
      return uploaded.etag;
    },
    pending,
  );
  const centralRecords: Buffer[] = [];
  const writer = new ResumableZipWriter(state.zip, {
    onData: (bytes) => sink.push(bytes),
    onCentralRecord: (recordBytes) => centralRecords.push(recordBytes),
  });

  // The file list, a page at a time.
  const pages = new Map<number, PlanEntry[]>();
  const planEntry = async (index: number): Promise<PlanEntry> => {
    const page = Math.floor(index / PLAN_PAGE_SIZE);
    let entries = pages.get(page);
    if (!entries) {
      const read = await readRoomZipScratchUpTo(
        planPagePath(payload, job.id, page),
        PLAN_PAGE_MAX_BYTES,
      );
      if (!read.ok) return stop(retry("storage_unavailable"));
      let json: unknown = null;
      try {
        json = JSON.parse(read.buffer.toString("utf8"));
      } catch {
        return stop(fail("invalid_payload"));
      }
      const parsed = planPageSchema.safeParse(json);
      if (!parsed.success) return stop(fail("invalid_payload"));
      entries = parsed.data;
      pages.set(page, entries);
    }
    const entry = entries[index % PLAN_PAGE_SIZE];
    if (!entry) return stop(fail("invalid_payload"));
    return entry;
  };

  // The documents, read again in batches: each must still exist, belong to
  // the room, be the same version and be allowed for the requester.
  const documents = new Map<string, DocumentRow | null>();
  const loadDocuments = async (fromIndex: number): Promise<void> => {
    const ids: string[] = [];
    for (
      let index = fromIndex;
      index < state.total && ids.length < DOCUMENT_BATCH_SIZE;
      index += 1
    ) {
      const entry = await planEntry(index);
      if (!documents.has(entry.d)) ids.push(entry.d);
    }
    if (ids.length === 0) return;
    const { data, error } = await supabase
      .from("documents")
      .select(
        "id, title, file_type, storage_path, converted_storage_path, conversion_status, data_room_id, folder_id",
      )
      .in("id", ids);
    if (error || !data) stop(retry("storage_unavailable"));
    for (const id of ids) documents.set(id, null);
    for (const row of data ?? []) documents.set(row.id, row);
  };
  let folderTree: { id: string; parent_folder_id: string | null }[] | null =
    null;
  const checkedDocument = async (
    index: number,
    entry: PlanEntry,
  ): Promise<DocumentRow & { storage_path: string }> => {
    if (!documents.has(entry.d)) await loadDocuments(index);
    const doc = documents.get(entry.d) ?? null;
    if (
      !doc ||
      doc.data_room_id !== payload.dataRoomId ||
      doc.storage_path !== entry.s
    ) {
      return stop(fail("source_missing"));
    }
    if (access.permissions.restricted) {
      if (!folderTree) {
        const tree = await loadRoomFolderTree(supabase, payload.dataRoomId);
        if (!tree.ok) return stop(retry("storage_unavailable"));
        folderTree = tree.lists;
      }
      const rule = await isDocumentAllowedForRoomLink({
        supabase,
        dataRoomId: payload.dataRoomId,
        document: doc,
        permissions: access.permissions,
        folders: folderTree,
      });
      if (!rule.allowed) {
        return stop(
          rule.reason === "unavailable"
            ? retry("storage_unavailable")
            : fail("access_revoked"),
        );
      }
    }
    return { ...doc, storage_path: entry.s };
  };

  let watermark: RoomZipWatermark | null = null;
  const timeLeftMs = (): number =>
    Math.max(1_000, ctx.deadlineAt - Date.now() - SAVE_RESERVE_MS);

  const addsWithinLimit = (bytes: number): void => {
    if (writer.snapshot().dataBytes + bytes > BACKGROUND_ZIP_MAX_BYTES) {
      stop(fail("limit_exceeded"));
    }
  };

  /** Copies (part of) a stored file. Returns true when the file is done. */
  const copyRawFile = async (
    entry: PlanEntry,
    storagePath: string,
  ): Promise<boolean> => {
    let open = writer.openEntry;
    if (!open) {
      const size = await getObjectByteLength({
        logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME,
        path: storagePath,
      });
      if (!size.ok) {
        return stop(
          size.status === 404
            ? fail("source_missing")
            : retry("storage_unavailable"),
        );
      }
      addsWithinLimit(size.byteLength);
      writer.beginFile(entry.p, size.byteLength, modifiedAt);
      open = writer.openEntry;
    } else if (open.name !== entry.p) {
      return stop(fail("invalid_payload"));
    }
    if (!open) return stop(fail("invalid_payload"));

    if (open.written < open.expectedSize) {
      const stream = await downloadObjectStream({
        logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME,
        path: storagePath,
        range: `bytes=${open.written}-${open.expectedSize - 1}`,
        signal: ctx.signal,
      });
      if (!stream.ok) {
        return stop(
          stream.status === 404 || stream.status === 416
            ? fail("source_missing")
            : retry("storage_unavailable"),
        );
      }
      try {
        for await (const chunk of stream.chunks) {
          try {
            writer.writeFileData(chunk);
          } catch {
            // The stored file is larger than when the job began.
            return stop(fail("source_missing"));
          }
          await sink.flushFull();
          if (Date.now() >= workUntil) break;
        }
      } catch (error) {
        if (error instanceof StepStop) throw error;
        console.warn("[room-zip] reading a file failed", {
          jobId: job.id,
          error,
        });
        return stop(retry("storage_unavailable"));
      } finally {
        await stream.close();
      }
    }

    const after = writer.openEntry;
    if (!after) return stop(fail("invalid_payload"));
    if (after.written < after.expectedSize) {
      // Paused: either time is up or the file ended early.
      if (Date.now() >= workUntil) return false;
      return stop(fail("source_missing"));
    }
    writer.endFile();
    return true;
  };

  let index = state.nextIndex;
  let finished = false;
  try {
    while (index < state.total && Date.now() < workUntil) {
      const entry = await planEntry(index);
      const doc = await checkedDocument(index, entry);
      if (entry.m === "w") {
        // Planned with a watermark: always marked, even if the owner has
        // turned watermarks off meanwhile (never weaker than planned).
        if (!access.link) return fail("invalid_payload");
        if (!watermark) {
          let resolved: RoomZipWatermark;
          try {
            resolved = await resolveRoomZipWatermark({
              supabase,
              link: access.link,
              verifiedEmail: access.verifiedEmail,
              requestedAt: modifiedAt,
            });
          } catch (error) {
            // Unreadable branding: never the default mark; try again later.
            if (error instanceof RoomZipWatermarkUnavailableError) {
              return retry("storage_unavailable");
            }
            throw error;
          }
          // Exactly the planned watermark: a dynamic line turned off (or on)
          // or a template edited since the list was made would give files
          // that differ from the rest of the archive, so no archive is made.
          if (!state.wm || roomZipWatermarkDigest(resolved) !== state.wm) {
            return fail("watermark_failed");
          }
          watermark = resolved;
        }
        const file = await watermarkedRoomZipFile({
          document: doc,
          watermark,
          timeoutMs: timeLeftMs,
        });
        if (!file.ok) {
          return file.code === "storage_unavailable"
            ? retry(file.code)
            : fail(file.code);
        }
        addsWithinLimit(file.bytes.byteLength);
        writer.addFile(entry.p, file.bytes, modifiedAt);
        await sink.flushFull();
        index += 1;
        continue;
      }
      if (
        access.link?.apply_watermark &&
        isWatermarkEligibleDocument({
          fileType: doc.file_type,
          storagePath: doc.storage_path,
        })
      ) {
        // The owner turned a required watermark on after the list was made:
        // this file was planned unmarked, so no archive is made.
        return fail("watermark_failed");
      }
      if (!(await copyRawFile(entry, doc.storage_path))) break;
      index += 1;
    }

    finished = index >= state.total && !writer.openEntry;
    if (finished && Date.now() < workUntil) {
      return await finishRun(
        ctx,
        record,
        state,
        writer,
        sink,
        centralRecords,
        parts,
      );
    }
  } catch (error) {
    if (error instanceof StepStop) return error.result;
    throw error;
  }

  // Save: keep the bytes after the last full part and this step's records.
  try {
    const rest = sink.rest();
    let nextPending: StoredObject | null = null;
    if (rest.byteLength > 0) {
      const path = roomZipScratchPath(
        payload.workspaceId,
        job.id,
        payload.runId,
        scratchName("pending"),
      );
      const stored = await putRoomZipScratch(path, rest);
      if (!stored.ok) return retry("storage_unavailable");
      nextPending = { path, bytes: rest.byteLength };
    }
    const central = [...state.central];
    if (centralRecords.length > 0) {
      const bytes = Buffer.concat(centralRecords);
      const path = roomZipScratchPath(
        payload.workspaceId,
        job.id,
        payload.runId,
        scratchName("central"),
      );
      const stored = await putRoomZipScratch(path, bytes);
      if (!stored.ok) return retry("storage_unavailable");
      central.push({ path, bytes: bytes.byteLength });
    }
    const nextState: WriterState = {
      ...state,
      nextIndex: index,
      zip: writer.snapshot(),
      parts,
      pending: nextPending,
      central,
    };
    const saved = await saveRoomZipWriterState({
      jobId: job.id,
      runId: payload.runId,
      version: record.state_version,
      writerState: nextState as unknown as Json,
    });
    if (!saved) return retry("storage_unavailable");
    return {
      kind: "continue",
      progress: { done: index, total: state.total },
    };
  } catch (error) {
    if (error instanceof StepStop) return error.result;
    throw error;
  }
};

/** The last step: central directory, end records, complete, ready. */
const finishRun = async (
  ctx: JobStepContext<RoomZipPayload, RoomZipProgress>,
  record: RoomZipRecord,
  state: WriterState,
  writer: ResumableZipWriter,
  sink: PartSink,
  centralRecords: Buffer[],
  parts: { partNumber: number; etag: string }[],
): Promise<Result> => {
  const { payload, job } = ctx;
  const central: Buffer[] = [];
  for (const stored of state.central) {
    const read = await readRoomZipScratch(stored.path, stored.bytes);
    if (!read.ok) return retry("storage_unavailable");
    central.push(read.bytes);
  }
  central.push(...centralRecords);
  writer.finish(central);
  await sink.flushAll();
  const archiveBytes = writer.snapshot().offset;

  const completed = await completeRoomZipArchiveUpload({
    path: state.archivePath,
    uploadId: state.uploadId,
    parts,
  });
  if (!completed.ok) {
    console.error("[room-zip] completing the archive upload failed", {
      jobId: job.id,
      status: completed.status,
    });
    // A part that no longer matches its ETag cannot be repaired.
    return completed.status >= 500
      ? retry("storage_unavailable")
      : fail("storage_unavailable");
  }
  const head = await headRoomZipArchive(state.archivePath);
  if (
    !head.ok ||
    (head.byteLength !== null && head.byteLength !== archiveBytes)
  ) {
    console.error("[room-zip] the stored archive has an unexpected size", {
      jobId: job.id,
    });
    return fail("storage_unavailable");
  }

  const readyAt = await ctx.now();
  const expiresAt = new Date(readyAt.getTime() + BACKGROUND_ZIP_RETENTION_MS);
  const marked = await markRoomZipReady({
    jobId: job.id,
    runId: payload.runId,
    version: record.state_version,
    storageKey: state.archivePath,
    archiveName: state.fileName,
    sizeBytes: archiveBytes,
    fileCount: state.total,
    readyAt,
    expiresAt,
  });
  if (!marked) return retry("storage_unavailable");

  try {
    await enqueueJob({
      type: ROOM_ZIP_CLEANUP_JOB_TYPE,
      workspaceId: payload.workspaceId,
      payload: {
        jobId: job.id,
        runId: payload.runId,
        workspaceId: payload.workspaceId,
      },
      actor: { type: "system", ref: "jobs.room_zip" },
      idempotencyKey: `room-zip-cleanup:${job.id}:${payload.runId}`,
      runAfter: expiresAt,
    });
  } catch (error) {
    // The archive stays until a later run of this job, or the job, is
    // removed; the status route already treats it as expired after
    // `expires_at`.
    console.error("[room-zip] scheduling the archive cleanup failed", {
      jobId: job.id,
      error,
    });
  }
  const scratch = await deleteRoomZipScratchObjects(
    payload.workspaceId,
    job.id,
    payload.runId,
  );
  if (!scratch.ok) {
    console.warn("[room-zip] scratch objects were not removed", {
      jobId: job.id,
    });
  }
  return { kind: "done", progress: { done: state.total, total: state.total } };
};

export const roomZipJobHandler: JobHandler<RoomZipPayload, RoomZipProgress> = {
  type: ROOM_ZIP_JOB_TYPE,
  payloadSchema: roomZipPayloadSchema,
  stepTimeoutMs: STEP_HARD_LIMIT_MS,

  async runStep(ctx) {
    const stepStartedAt = Date.now();
    const { payload, job } = ctx;
    const record = await getRoomZipRecord(job.id);
    if (!record || record.run_id !== payload.runId) {
      // The request route writes the record just after the job; wait for it.
      if (Date.now() - Date.parse(payload.requestedAt) > RECORD_WAIT_MS) {
        return fail("invalid_payload");
      }
      return { kind: "continue", progress: { done: 0, total: 0 } };
    }
    if (record.status === "ready") {
      const total = record.file_count ?? 0;
      return { kind: "done", progress: { done: total, total } };
    }
    if (record.status !== "preparing") return fail("source_missing");
    if (
      record.workspace_id !== payload.workspaceId ||
      record.data_room_id !== payload.dataRoomId
    ) {
      return fail("invalid_payload");
    }

    try {
      const access = await checkAccess(payload, record);

      let state = parseWriterState(record.writer_state);
      if (!state || state.runId !== payload.runId) {
        const earlier = earlierRunSchema.safeParse(record.writer_state);
        if (earlier.success && earlier.data.runId !== payload.runId) {
          await discardRun(payload.workspaceId, job.id, earlier.data);
        }
        state = null;
      }
      if (!state) return await planRun(ctx, record, access);
      return await writeRun(ctx, record, access, state, stepStartedAt);
    } catch (error) {
      if (error instanceof StepStop) return error.result;
      throw error;
    }
  },

  async onDead({ job }) {
    // The record names the run, so this works even when the payload no
    // longer parses (a worker that kept stopping).
    const record = await getRoomZipRecord(job.id);
    if (!record) return;
    const state = earlierRunSchema.safeParse(record.writer_state);
    if (state.success && state.data.runId === record.run_id) {
      await discardRun(record.workspace_id, job.id, state.data);
    } else {
      await deleteRoomZipRunObjects(record.workspace_id, job.id, record.run_id);
    }
    await markRoomZipFailed({ jobId: job.id, runId: record.run_id });
  },
};

/**
 * `room.zip.cleanup`: deletes a ready archive once its retention time has
 * passed (the job runs at `expires_at`).
 */
export const roomZipCleanupJobHandler: JobHandler<
  RoomZipCleanupPayload,
  { deleted: boolean }
> = {
  type: ROOM_ZIP_CLEANUP_JOB_TYPE,
  payloadSchema: cleanupPayloadSchema,

  async runStep({ payload }) {
    const record = await getRoomZipRecord(payload.jobId);
    if (record && record.run_id === payload.runId) {
      await markRoomZipExpired({ jobId: payload.jobId, runId: payload.runId });
    }
    const deleted = await deleteRoomZipRunObjects(
      payload.workspaceId,
      payload.jobId,
      payload.runId,
    );
    if (!deleted.ok) return { kind: "retry", code: "storage_unavailable" };
    return { kind: "done", progress: { deleted: true } };
  },
};
