import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import {
  isCompletedConversionEligibleExtension,
  isPdfExtension,
} from "@/lib/fileTypes";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  authorizeJobForCaller,
  jobActorForCaller,
  toCallerJobView,
} from "@/server/jobs/access";
import { clearJobProgressRow, getJobRow } from "@/server/jobs/db";
import { enqueueJob } from "@/server/jobs/enqueue";
import type {
  CallerJobView,
  JobHandler,
  JobJson,
  JobStepContext,
  JobStepResult,
} from "@/server/jobs/types";
import {
  parseServiceCaller,
  serviceFailure,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";

// Room scan inventories (Pre-AI, item 19).
//
// A `room.inventory` job walks one room for one member: first the room's
// folders, then its files, each with keyset pages (`id > cursor`, ordered by
// id) of at most 1,000 rows, the PostgREST cap. A list ends only on an empty
// page, never on a short one. Each file is listed once, with:
//
// - `eligible`: a PDF, or an Office file with its PDF rendition, whose page
//   count the documents table stores;
// - `skipped`: a type that has no pages to read (images, video, audio, other);
// - `unreadable`: processing failed, or an Office file has no PDF rendition;
// - `unknown_pages`: a page-based file whose page count is not stored yet
//   (still processing, or never counted).
//
// Page counts come only from `documents.num_pages`; the engine is not called.
//
// Who sees what: a member's room access is all or nothing
// (`user_can_access_data_room`, item 1), so the job lists the files that
// belong to the room (`data_room_id` and workspace) and sit at the room's top
// level or in a folder that reaches the top level inside the room. Nothing
// else is read, so a file the member cannot see changes neither the counts
// nor the names. Access is checked again before every step and on every
// read; a member who lost access stops the job (`access_revoked`) and reads
// nothing.
//
// The result has `complete: true` and totals only when the last page of the
// last list came back empty. A stopped, cancelled or failed walk has no
// result (its saved progress is removed), so a partial total can never look
// complete.

export const ROOM_INVENTORY_JOB_TYPE = "room.inventory";

/** The most files and folders one inventory lists (as the room ZIP). */
export const ROOM_INVENTORY_MAX_FILES = 20_000;
export const ROOM_INVENTORY_MAX_FOLDERS = 20_000;

/** Rows per request: PostgREST's `max_rows`. */
const PAGE_SIZE = 1_000;
/** Pages one step may read before it saves its progress. */
const MAX_PAGES_PER_STEP = 10;
/** Time kept free at the end of a step for saving its progress. */
const STEP_SAVE_RESERVE_MS = 5_000;
const STEP_TIMEOUT_MS = 30_000;

const READ_DEFAULT_LIMIT = 50;
const READ_MAX_LIMIT = 200;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const ROOM_INVENTORY_ENTRY_STATUSES = [
  "eligible",
  "skipped",
  "unreadable",
  "unknown_pages",
] as const;

export type RoomInventoryEntryStatus =
  (typeof ROOM_INVENTORY_ENTRY_STATUSES)[number];

/** One file. Same shape as `ExtensionInventoryEntry`. */
export type RoomInventoryEntry = {
  documentId: string;
  folderId: string | null;
  title: string;
  fileType: string;
  status: RoomInventoryEntryStatus;
  /** Null when not known. */
  pageCount: number | null;
  /** The file version the entry describes (see `roomInventoryVersionRef`). */
  versionRef: string;
};

/** Same shape as `ExtensionInventoryTotals`. */
export type RoomInventoryTotals = {
  files: number;
  eligibleFiles: number;
  /** The sum of the eligible files' page counts. */
  eligiblePages: number;
  skippedFiles: number;
  unreadableFiles: number;
  unknownPageFiles: number;
};

export type RoomInventoryPage = {
  items: readonly RoomInventoryEntry[];
  /** Null on the last page. */
  nextCursor: string | null;
};

export type RoomInventoryRead = {
  job: CallerJobView;
  /** True, with totals and entries, only after the last page was read. */
  complete: boolean;
  totals: RoomInventoryTotals | null;
  page: RoomInventoryPage;
};

const payloadSchema = z.object({
  dataRoomId: z.string().regex(UUID_PATTERN),
  /** The member the inventory is for. */
  userId: z.string().regex(UUID_PATTERN),
});

export type RoomInventoryPayload = z.infer<typeof payloadSchema>;

// Stored progress. An entry is a tuple to keep a large room's row small:
// [documentId, folderId, title, fileType, status, pageCount, versionRef].
const entryTupleSchema = z.tuple([
  z.string(),
  z.string().nullable(),
  z.string(),
  z.string(),
  z.enum(ROOM_INVENTORY_ENTRY_STATUSES),
  z.number().int().nonnegative().nullable(),
  z.string(),
]);

type EntryTuple = z.infer<typeof entryTupleSchema>;

const totalsSchema = z.object({
  files: z.number().int(),
  eligibleFiles: z.number().int(),
  eligiblePages: z.number().int(),
  skippedFiles: z.number().int(),
  unreadableFiles: z.number().int(),
  unknownPageFiles: z.number().int(),
});

const progressSchema = z.discriminatedUnion("phase", [
  z.object({
    v: z.literal(1),
    phase: z.literal("folders"),
    cursor: z.string().nullable(),
    /** [folderId, parentFolderId] of every room folder read so far. */
    folders: z.array(z.tuple([z.string(), z.string().nullable()])),
  }),
  z.object({
    v: z.literal(1),
    phase: z.literal("files"),
    cursor: z.string().nullable(),
    /** The room folders that reach the room's top level. */
    folderIds: z.array(z.string()),
    folderCount: z.number().int(),
    entries: z.array(entryTupleSchema),
  }),
  z.object({
    v: z.literal(1),
    phase: z.literal("complete"),
    complete: z.literal(true),
    folderCount: z.number().int(),
    totals: totalsSchema,
    entries: z.array(entryTupleSchema),
  }),
]);

type InventoryProgress = z.infer<typeof progressSchema>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * `"dv_" + first 32 hex of sha256(workspaceId:documentId:storage_path)`, the
 * plan's version reference. Item 18's `versionRef.ts` owns this rule; this
 * copy must give the same value and is replaced by it at integration.
 */
export const roomInventoryVersionRef = (
  workspaceId: string,
  documentId: string,
  storagePath: string,
): string =>
  `dv_${createHash("sha256")
    .update(`${workspaceId}:${documentId}:${storagePath}`)
    .digest("hex")
    .slice(0, 32)}`;

type DocumentRow = {
  id: string;
  folder_id: string | null;
  title: string | null;
  file_type: string | null;
  storage_path: string | null;
  converted_storage_path: string | null;
  conversion_status: string | null;
  conversion_fallback_reason: string | null;
  num_pages: number | null;
};

const DOCUMENT_COLUMNS =
  "id, folder_id, title, file_type, storage_path, converted_storage_path, conversion_status, conversion_fallback_reason, num_pages";

const knownPageCount = (value: number | null): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;

/** The file's extension: `file_type`, else the title's last suffix. */
const extensionOf = (row: DocumentRow): string => {
  const stored = (row.file_type ?? "").trim().toLowerCase();
  if (stored) return stored.replace(/^\./, "");
  const title = row.title ?? "";
  const dot = title.lastIndexOf(".");
  return dot >= 0 ? title.slice(dot + 1).toLowerCase() : "";
};

/** A file's status and page count, from what the documents table stores. */
export const classifyRoomInventoryFile = (
  row: Pick<
    DocumentRow,
    | "file_type"
    | "title"
    | "converted_storage_path"
    | "conversion_status"
    | "conversion_fallback_reason"
    | "num_pages"
  >,
): { status: RoomInventoryEntryStatus; pageCount: number | null } => {
  const ext = extensionOf({
    id: "",
    folder_id: null,
    storage_path: null,
    ...row,
  });
  const pageCount = knownPageCount(row.num_pages);
  const conversion = row.conversion_status;

  if (isPdfExtension(ext)) {
    if (conversion === "failed") return { status: "unreadable", pageCount };
    if (conversion === "completed") {
      if (pageCount !== null) return { status: "eligible", pageCount };
      // Processing finished without a page count and with a failure reason:
      // the PDF could not be read.
      return row.conversion_fallback_reason
        ? { status: "unreadable", pageCount: null }
        : { status: "unknown_pages", pageCount: null };
    }
    return { status: "unknown_pages", pageCount };
  }

  if (isCompletedConversionEligibleExtension(ext)) {
    if (conversion === "failed") return { status: "unreadable", pageCount };
    if (conversion === "completed") {
      // Without its PDF rendition the viewer serves the original file, so
      // there are no pages to read.
      if (!row.converted_storage_path) {
        return { status: "unreadable", pageCount: null };
      }
      return pageCount !== null
        ? { status: "eligible", pageCount }
        : { status: "unknown_pages", pageCount: null };
    }
    return { status: "unknown_pages", pageCount };
  }

  return { status: "skipped", pageCount: null };
};

const toEntry = (tuple: EntryTuple): RoomInventoryEntry => ({
  documentId: tuple[0],
  folderId: tuple[1],
  title: tuple[2],
  fileType: tuple[3],
  status: tuple[4],
  pageCount: tuple[5],
  versionRef: tuple[6],
});

const totalsOf = (entries: readonly EntryTuple[]): RoomInventoryTotals => {
  const totals: RoomInventoryTotals = {
    files: 0,
    eligibleFiles: 0,
    eligiblePages: 0,
    skippedFiles: 0,
    unreadableFiles: 0,
    unknownPageFiles: 0,
  };
  for (const entry of entries) {
    totals.files += 1;
    switch (entry[4]) {
      case "eligible":
        totals.eligibleFiles += 1;
        totals.eligiblePages += entry[5] ?? 0;
        break;
      case "skipped":
        totals.skippedFiles += 1;
        break;
      case "unreadable":
        totals.unreadableFiles += 1;
        break;
      case "unknown_pages":
        totals.unknownPageFiles += 1;
        break;
    }
  }
  return totals;
};

/**
 * The folders that reach the room's top level through parents inside the
 * room. A folder whose chain leaves the room or loops is left out, and so
 * are its files.
 */
const reachableFolderIds = (
  folders: readonly (readonly [string, string | null])[],
): string[] => {
  const parentOf = new Map(folders.map(([id, parent]) => [id, parent]));
  const reachable = new Map<string, boolean>();
  const resolve = (start: string): boolean => {
    const chain: string[] = [];
    const onChain = new Set<string>();
    let current: string | null = start;
    let result = false;
    while (current !== null) {
      const known = reachable.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      if (onChain.has(current) || !parentOf.has(current)) {
        result = false;
        break;
      }
      chain.push(current);
      onChain.add(current);
      const parent: string | null | undefined = parentOf.get(current);
      if (parent === null || parent === undefined) {
        result = parent === null;
        break;
      }
      current = parent;
    }
    for (const id of chain) reachable.set(id, result);
    return result;
  };
  return folders.map(([id]) => id).filter((id) => resolve(id));
};

type RoomAccess = "allowed" | "denied" | "missing" | "unavailable";

type RoomRightsClient = {
  rpc: (
    fn: "user_can_access_data_room",
    args: { p_user_id: string; p_room_id: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

/**
 * Whether the user may see the room now: the room is in the workspace and
 * `user_can_access_data_room` (item 1) allows the user. Tells a database
 * error (`unavailable`) apart from a refusal, so a job retries the former.
 */
const roomAccessNow = async (params: {
  userId: string;
  workspaceId: string;
  dataRoomId: string;
}): Promise<RoomAccess> => {
  if (
    !UUID_PATTERN.test(params.userId) ||
    !UUID_PATTERN.test(params.workspaceId) ||
    !UUID_PATTERN.test(params.dataRoomId)
  ) {
    return "denied";
  }
  try {
    const supabase = createSupabaseServiceClient();
    const room = await supabase
      .from("data_rooms")
      .select("id, workspace_id")
      .eq("id", params.dataRoomId)
      .maybeSingle();
    if (room.error) {
      console.error("[room-inventory] room lookup failed", room.error);
      return "unavailable";
    }
    if (!room.data) return "missing";
    if (room.data.workspace_id !== params.workspaceId) return "denied";
    const answer = await (supabase as unknown as RoomRightsClient).rpc(
      "user_can_access_data_room",
      { p_user_id: params.userId, p_room_id: params.dataRoomId },
    );
    if (answer.error) {
      console.error("[room-inventory] rights check failed", answer.error);
      return "unavailable";
    }
    return answer.data === true ? "allowed" : "denied";
  } catch (error) {
    console.error("[room-inventory] access check failed", { error });
    return "unavailable";
  }
};

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

type Step = JobStepResult<JobJson>;

const retry = (code: string): Step => ({ kind: "retry", code });
const fail = (code: string): Step => ({ kind: "fail", code });

const saveProgress = (progress: InventoryProgress): Step => ({
  kind: "continue",
  progress: progress as unknown as JobJson,
});

const runInventoryStep = async (
  ctx: JobStepContext<RoomInventoryPayload, JobJson>,
): Promise<Step> => {
  const { payload, job } = ctx;
  const workspaceId = job.workspaceId;
  if (!workspaceId) return fail("invalid_payload");

  // Authorization at execution: the member must still see the room.
  const access = await roomAccessNow({
    userId: payload.userId,
    workspaceId,
    dataRoomId: payload.dataRoomId,
  });
  if (access === "unavailable") return retry("storage_unavailable");
  if (access === "missing") return fail("source_missing");
  if (access === "denied") return fail("access_revoked");

  let progress: InventoryProgress;
  if (ctx.progress === null) {
    progress = { v: 1, phase: "folders", cursor: null, folders: [] };
  } else {
    const parsed = progressSchema.safeParse(ctx.progress);
    if (!parsed.success) return fail("invalid_payload");
    progress = parsed.data;
  }
  if (progress.phase === "complete") {
    return { kind: "done", progress: progress as unknown as JobJson };
  }

  const supabase = createSupabaseServiceClient();
  const workUntil = ctx.deadlineAt - STEP_SAVE_RESERVE_MS;
  let pages = 0;
  const hasTime = (): boolean =>
    pages < MAX_PAGES_PER_STEP && Date.now() < workUntil && !ctx.signal.aborted;

  // Folders, a keyset page at a time.
  while (progress.phase === "folders" && hasTime()) {
    let query = supabase
      .from("folders")
      .select("id, parent_folder_id")
      .eq("data_room_id", payload.dataRoomId)
      .eq("workspace_id", workspaceId);
    if (progress.cursor !== null) query = query.gt("id", progress.cursor);
    const { data, error } = await query
      .order("id", { ascending: true })
      .limit(PAGE_SIZE);
    pages += 1;
    if (error || !Array.isArray(data)) return retry("storage_unavailable");
    if (data.length === 0) {
      // The last folder page: keep only folders inside the room's tree.
      const folderIds = reachableFolderIds(progress.folders);
      progress = {
        v: 1,
        phase: "files",
        cursor: null,
        folderIds,
        folderCount: folderIds.length,
        entries: [],
      };
      break;
    }
    if (progress.folders.length + data.length > ROOM_INVENTORY_MAX_FOLDERS) {
      return fail("limit_exceeded");
    }
    for (const row of data) {
      progress.folders.push([row.id, row.parent_folder_id ?? null]);
    }
    progress.cursor = data[data.length - 1]!.id;
  }

  // Files, a keyset page at a time; each file once.
  if (progress.phase === "files") {
    const folders = new Set(progress.folderIds);
    const seen = new Set(progress.entries.map((entry) => entry[0]));
    while (hasTime()) {
      let query = supabase
        .from("documents")
        .select(DOCUMENT_COLUMNS)
        .eq("data_room_id", payload.dataRoomId)
        .eq("workspace_id", workspaceId);
      if (progress.cursor !== null) query = query.gt("id", progress.cursor);
      const { data, error } = await query
        .order("id", { ascending: true })
        .limit(PAGE_SIZE);
      pages += 1;
      if (error || !Array.isArray(data)) return retry("storage_unavailable");
      if (data.length === 0) {
        // The last file page: only now is the inventory complete.
        const complete: InventoryProgress = {
          v: 1,
          phase: "complete",
          complete: true,
          folderCount: progress.folderCount,
          totals: totalsOf(progress.entries),
          entries: progress.entries,
        };
        return { kind: "done", progress: complete as unknown as JobJson };
      }
      for (const row of data) {
        if (seen.has(row.id)) continue;
        if (row.folder_id !== null && !folders.has(row.folder_id)) continue;
        if (!row.storage_path) continue;
        if (progress.entries.length >= ROOM_INVENTORY_MAX_FILES) {
          return fail("limit_exceeded");
        }
        const { status, pageCount } = classifyRoomInventoryFile(row);
        seen.add(row.id);
        progress.entries.push([
          row.id,
          row.folder_id,
          row.title ?? "",
          extensionOf(row),
          status,
          pageCount,
          roomInventoryVersionRef(workspaceId, row.id, row.storage_path),
        ]);
      }
      progress.cursor = data[data.length - 1]!.id;
    }
  }

  return saveProgress(progress);
};

/** What a caller sees of a running inventory: counts so far, no names. */
const viewInventoryProgress = (progress: JobJson | null): JobJson | null => {
  if (progress === null) return null;
  const parsed = progressSchema.safeParse(progress);
  if (!parsed.success) return null;
  const value = parsed.data;
  switch (value.phase) {
    case "folders":
      return {
        phase: "folders",
        foldersListed: value.folders.length,
        filesListed: 0,
        complete: false,
      };
    case "files":
      return {
        phase: "files",
        foldersListed: value.folderCount,
        filesListed: value.entries.length,
        complete: false,
      };
    case "complete":
      return {
        phase: "complete",
        foldersListed: value.folderCount,
        filesListed: value.entries.length,
        complete: true,
      };
  }
};

export const roomInventoryJobHandler: JobHandler<
  RoomInventoryPayload,
  JobJson
> = {
  type: ROOM_INVENTORY_JOB_TYPE,
  payloadSchema,
  stepTimeoutMs: STEP_TIMEOUT_MS,
  maxAttempts: 5,
  runStep: runInventoryStep,
  // A dead walk keeps no file names (the dead list shows progress).
  onDead: async ({ job }) => {
    await clearJobProgressRow(job.id);
  },
  // Only the member the inventory is for, while they still see the room.
  canAccess: async ({ job, payload, caller }) => {
    if (job.workspaceId !== caller.workspaceId) return false;
    if (payload.userId.toLowerCase() !== caller.userId.toLowerCase()) {
      return false;
    }
    return (
      (await roomAccessNow({
        userId: caller.userId,
        workspaceId: caller.workspaceId,
        dataRoomId: payload.dataRoomId,
      })) === "allowed"
    );
  },
  viewProgress: (progress) => viewInventoryProgress(progress),
};

// ---------------------------------------------------------------------------
// Services (the add-on's `services.inventory`)
// ---------------------------------------------------------------------------

const startInputSchema = z
  .object({
    dataRoomId: z.string().regex(UUID_PATTERN),
    requestKey: z.string().regex(REQUEST_KEY_PATTERN).optional(),
  })
  .strict();

/**
 * Starts the room's inventory for the caller, or returns the one already
 * under the same request key (`latest` when none is given), whatever its
 * state. A dead or cancelled one under the key starts again. Pass a new
 * `requestKey` for a fresh inventory of a room that changed.
 */
export const startRoomInventory = async (
  callerInput: ServiceCaller,
  input: { dataRoomId: string; requestKey?: string },
): Promise<ServiceResult<{ job: CallerJobView }>> => {
  const parsedCaller = parseServiceCaller(callerInput);
  if (!parsedCaller.ok) return parsedCaller;
  const caller = parsedCaller.caller;
  const parsed = startInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("The request is not valid.");
  const dataRoomId = parsed.data.dataRoomId.toLowerCase();

  if (!backgroundJobsEnabled()) {
    return serviceFailure(
      503,
      "SERVICE_UNAVAILABLE",
      "Background jobs are switched off.",
    );
  }

  const access = await roomAccessNow({
    userId: caller.userId,
    workspaceId: caller.workspaceId,
    dataRoomId,
  });
  if (access === "unavailable") {
    return serviceFailure(
      503,
      "SERVICE_UNAVAILABLE",
      "The room could not be checked. Try again.",
    );
  }
  if (access !== "allowed") return serviceNotFound("Data room not found.");

  const enqueueInput = {
    type: ROOM_INVENTORY_JOB_TYPE,
    workspaceId: caller.workspaceId,
    payload: { dataRoomId, userId: caller.userId },
    actor: jobActorForCaller(caller),
    idempotencyKey: [
      ROOM_INVENTORY_JOB_TYPE,
      caller.workspaceId,
      dataRoomId,
      caller.userId,
      parsed.data.requestKey ?? "latest",
    ].join(":"),
  };

  try {
    let result = await enqueueJob(enqueueInput);
    if (result.status === "dead" || result.status === "cancelled") {
      result = await enqueueJob({ ...enqueueInput, restartFinished: true });
    }
    const view = await getJobRow(result.id);
    if (!view) return serviceServerError();
    return serviceOk({ job: toCallerJobView(view, roomInventoryJobHandler) });
  } catch (error) {
    console.error("[room-inventory] start failed", { dataRoomId, error });
    return serviceServerError();
  }
};

const readInputSchema = z
  .object({
    jobId: z.string().regex(UUID_PATTERN),
    limit: z.number().int().min(1).max(READ_MAX_LIMIT).optional(),
    cursor: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();

const encodeCursor = (documentId: string): string =>
  Buffer.from(`inv:${documentId}`, "utf8").toString("base64url");

const decodeCursor = (cursor: string): string | null => {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  if (!text.startsWith("inv:")) return null;
  const id = text.slice(4);
  return UUID_PATTERN.test(id) ? id.toLowerCase() : null;
};

/**
 * Reads an inventory for the caller, checking the workspace, that it is the
 * caller's own and that they still see the room. Entries and totals come
 * only when the walk completed; before that, and for a stopped, cancelled
 * or failed walk, `complete` is false, `totals` null and the page empty.
 * Entries are ordered by document id.
 */
export const readRoomInventory = async (
  caller: ServiceCaller,
  input: { jobId: string; limit?: number; cursor?: string | null },
): Promise<ServiceResult<RoomInventoryRead>> => {
  const parsed = readInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("The request is not valid.");

  const authorized = await authorizeJobForCaller(caller, parsed.data.jobId, {
    type: ROOM_INVENTORY_JOB_TYPE,
  });
  if (!authorized.ok) return authorized;
  const { job, status } = authorized.authorized;

  const empty: RoomInventoryRead = {
    job,
    complete: false,
    totals: null,
    page: { items: [], nextCursor: null },
  };
  if (status.status !== "succeeded") return serviceOk(empty);
  const progress = progressSchema.safeParse(status.progress);
  if (!progress.success || progress.data.phase !== "complete") {
    return serviceOk(empty);
  }

  let after: string | null = null;
  if (parsed.data.cursor) {
    after = decodeCursor(parsed.data.cursor);
    if (!after) return serviceInvalidInput("The cursor is not valid.");
  }
  const limit = parsed.data.limit ?? READ_DEFAULT_LIMIT;
  const entries = [...progress.data.entries].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const start =
    after === null ? 0 : entries.findIndex((entry) => entry[0] > after);
  const from = start < 0 ? entries.length : start;
  const slice = entries.slice(from, from + limit);
  const last = slice[slice.length - 1];
  const nextCursor =
    last && from + slice.length < entries.length ? encodeCursor(last[0]) : null;

  return serviceOk({
    job,
    complete: true,
    totals: progress.data.totals,
    page: { items: slice.map(toEntry), nextCursor },
  });
};
