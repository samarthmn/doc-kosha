import "server-only";

import { z } from "zod";

import {
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  PDF_PROCESSING_MAX_INPUT_BYTES,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import {
  isCompletedConversionEligibleExtension,
  isImageExtension,
  isPdfExtension,
} from "@/lib/fileTypes";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  runWithinOperationDeadline,
  type OperationDeadline,
} from "@/server/operationDeadline";
import {
  readCallerPermission,
  type CallerPermissionReader,
  parseServiceCaller,
  serviceFailure,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
} from "@/server/serviceCaller";
import { downloadToBufferBounded } from "@/server/storage";
import { reportEngineOperationFailure } from "@/lib/engineTelemetry";
import {
  createEngineFailure,
  engineFailureSchema,
  toPublicEngineFailure,
  type EngineFailure,
  type EngineOperation,
} from "@/server/engineErrors";
import { RecentItems } from "@/modules/documents/server/recentItems";
import {
  computeVersionRef,
  type VersionRef,
} from "@/modules/documents/server/versionRef";

// The one file of a document that derived reads (page text, page images, page
// pictures) may open for a caller (Pre-AI items 16 and 17):
//
// - a PDF: its own current file (`storage_path`), rendition `original`;
// - an Office, CSV or Markdown file: its converted PDF
//   (`converted_storage_path`), rendition `converted`, and only once the
//   conversion has completed. The original is never read, even when the
//   conversion failed (the viewer's fallback to the original does not apply
//   here);
// - a picture (PNG, JPG, WebP): its own current file, and only for a read that
//   asks for pictures. It counts as one page;
// - anything else (audio, video, archives): no rendition.
//
// The caller's user must be able to read the document's scope now (item 1's
// `readCallerPermission`), and the document must not be part of an active
// deletion. A missing document, a document of another workspace and a
// document the caller cannot read all answer `not_accessible`, so an id from
// elsewhere reveals nothing. Results never carry the storage path or bucket.
//
// Opened files stay in memory for a minute after their last use, at most
// 100 MB of them together (recentItems.ts). Access is checked before each use.

export type DocumentRendition = "original" | "converted";

export type RenditionUnavailableStatus =
  "unsupported_format" | "not_converted" | "not_accessible";

type RenditionBucket =
  | typeof STORAGE_BUCKET_NAME
  | typeof DATA_ROOM_STORAGE_BUCKET_NAME
  | typeof CONVERTED_STORAGE_BUCKET_NAME
  | typeof DATA_ROOM_CONVERTED_BUCKET_NAME;

/** Server-side only: never return `location` to a caller. */
export type PermittedRendition = {
  workspaceId: string;
  documentId: string;
  dataRoomId: string | null;
  fileType: string;
  rendition: DocumentRendition;
  content: "pdf" | "picture";
  versionRef: VersionRef;
  location: {
    logicalBucket: RenditionBucket;
    path: string;
    /** The document row's paths when it was read, to detect a replacement. */
    storagePath: string;
    convertedStoragePath: string | null;
  };
};

export type RenditionLookup =
  | { kind: "readable"; rendition: PermittedRendition }
  | { kind: "unavailable"; status: RenditionUnavailableStatus };

const DOCUMENT_COLUMNS =
  "id,workspace_id,data_room_id,file_type,storage_path,converted_storage_path,conversion_status" as const;

const documentRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  data_room_id: z.string().nullable(),
  file_type: z.string(),
  storage_path: z.string(),
  converted_storage_path: z.string().nullable(),
  conversion_status: z.string(),
});

type DocumentRow = z.infer<typeof documentRowSchema>;

type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

type RecentFiles = RecentItems<Uint8Array>;

export type PermittedRenditionDeps = {
  createServiceClient?: () => ServiceClient;
  hasPermission?: CallerPermissionReader;
  downloadBounded?: typeof downloadToBufferBounded;
  /** Null keeps no file. A `downloadBounded` of its own keeps none either. */
  recentFiles?: RecentFiles | null;
};

/** How long a file or its text stays in memory after its last use. */
export const RECENT_ITEM_TTL_MS = 60_000;

// On globalThis so that every server bundle shares the one limit.
type GlobalWithRecentFiles = typeof globalThis & {
  __dockoshaRecentFiles?: RecentFiles;
};
const recentFilesOf = (deps: PermittedRenditionDeps): RecentFiles | null => {
  if (deps.recentFiles !== undefined) return deps.recentFiles;
  if (deps.downloadBounded) return null;
  return ((globalThis as GlobalWithRecentFiles).__dockoshaRecentFiles ??=
    new RecentItems<Uint8Array>(
      PDF_PROCESSING_MAX_INPUT_BYTES,
      RECENT_ITEM_TTL_MS,
    ));
};

/** The document an item in memory belongs to, within its workspace. */
export const recentItemOwner = (
  workspaceId: string,
  documentId: string,
): string => `${workspaceId}/${documentId}`.toLowerCase();

/** Names exactly one stored file of one version in one workspace. */
export const recentItemKey = (rendition: PermittedRendition): string =>
  JSON.stringify([
    recentItemOwner(rendition.workspaceId, rendition.documentId),
    rendition.versionRef,
    rendition.rendition,
    rendition.location.logicalBucket,
    rendition.location.path,
  ]);

const documentIdSchema = z.string().uuid();

const unavailable = (
  status: RenditionUnavailableStatus,
): ServiceResult<{ lookup: RenditionLookup }> =>
  serviceOk({ lookup: { kind: "unavailable", status } });

const loadDocumentRow = async (
  supabase: ServiceClient,
  workspaceId: string,
  documentId: string,
): Promise<{ ok: true; row: DocumentRow | null } | { ok: false }> => {
  const { data, error } = await supabase
    .from("documents")
    .select(DOCUMENT_COLUMNS)
    .eq("id", documentId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) {
    console.error("[documents.rendition] failed to load document", error);
    return { ok: false };
  }
  if (!data) return { ok: true, row: null };
  const parsed = documentRowSchema.safeParse(data);
  if (!parsed.success) {
    console.error("[documents.rendition] unexpected document row shape");
    return { ok: false };
  }
  return { ok: true, row: parsed.data };
};

const callerCanRead = (
  caller: ServiceCaller,
  row: DocumentRow,
  hasPermission: CallerPermissionReader,
): Promise<boolean | null> =>
  row.data_room_id
    ? hasPermission(caller, {
        kind: "data_room.read",
        roomId: row.data_room_id,
      })
    : hasPermission(caller, { kind: "workspace_documents.read" });

export type RenditionOptions = {
  /** Also open a picture file. Default: it is an `unsupported_format`. */
  pictures?: boolean;
};

/** True while a deletion that covers the document is in progress. */
const isBeingDeleted = async (
  supabase: ServiceClient,
  workspaceId: string,
  documentId: string,
): Promise<{ ok: true; deleting: boolean } | { ok: false }> => {
  const { data, error } = await supabase
    .from("document_deletion_claims")
    .select("claim_token")
    .eq("workspace_id", workspaceId)
    .eq("status", "active")
    .contains("document_ids", [documentId])
    .limit(1);
  if (error) {
    console.error("[documents.rendition] failed to read deletion claims", {
      error,
    });
    return { ok: false };
  }
  return { ok: true, deleting: (data ?? []).length > 0 };
};

const renditionOf = (
  row: DocumentRow,
  options: RenditionOptions,
):
  | { ok: true; rendition: PermittedRendition }
  | { ok: false; status: RenditionUnavailableStatus } => {
  const fileType = row.file_type.trim().toLowerCase();
  const inRoom = row.data_room_id !== null;
  const storagePath = row.storage_path.trim();
  if (!storagePath) return { ok: false, status: "not_accessible" };
  const base = {
    workspaceId: row.workspace_id,
    documentId: row.id,
    dataRoomId: row.data_room_id,
    fileType,
    versionRef: computeVersionRef({
      workspaceId: row.workspace_id,
      documentId: row.id,
      storagePath: row.storage_path,
    }),
  };
  const convertedStoragePath = row.converted_storage_path?.trim() || null;

  const isPicture = isImageExtension(fileType);
  if (isPdfExtension(fileType) || (isPicture && options.pictures)) {
    return {
      ok: true,
      rendition: {
        ...base,
        rendition: "original",
        content: isPicture ? "picture" : "pdf",
        location: {
          logicalBucket: inRoom
            ? DATA_ROOM_STORAGE_BUCKET_NAME
            : STORAGE_BUCKET_NAME,
          path: row.storage_path,
          storagePath: row.storage_path,
          convertedStoragePath: row.converted_storage_path,
        },
      },
    };
  }

  if (isCompletedConversionEligibleExtension(fileType)) {
    if (row.conversion_status !== "completed" || !convertedStoragePath) {
      return { ok: false, status: "not_converted" };
    }
    return {
      ok: true,
      rendition: {
        ...base,
        rendition: "converted",
        content: "pdf",
        location: {
          logicalBucket: inRoom
            ? DATA_ROOM_CONVERTED_BUCKET_NAME
            : CONVERTED_STORAGE_BUCKET_NAME,
          path: convertedStoragePath,
          storagePath: row.storage_path,
          convertedStoragePath: row.converted_storage_path,
        },
      },
    };
  }

  return { ok: false, status: "unsupported_format" };
};

/**
 * Finds the rendition the caller may read. `ok: false` only for an invalid
 * caller (400 `INVALID_CALLER`) or a server error; every refusal about the
 * document itself is an `unavailable` lookup with its status.
 */
export const resolvePermittedRendition = async (
  caller: ServiceCaller,
  documentId: string,
  deps: PermittedRenditionDeps = {},
  options: RenditionOptions = {},
): Promise<ServiceResult<{ lookup: RenditionLookup }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const checkedCaller = parsedCaller.caller;

  const parsedId = documentIdSchema.safeParse(documentId);
  if (!parsedId.success) return unavailable("not_accessible");
  const id = parsedId.data.toLowerCase();

  try {
    const supabase = (
      deps.createServiceClient ?? createSupabaseServiceClient
    )();
    const loaded = await loadDocumentRow(
      supabase,
      checkedCaller.workspaceId,
      id,
    );
    if (!loaded.ok) return serviceServerError("Failed to load the document.");
    const recentFiles = recentFilesOf(deps);
    const owner = recentItemOwner(checkedCaller.workspaceId, id);
    if (!loaded.row) {
      recentFiles?.dropOthers(owner, null);
      return unavailable("not_accessible");
    }

    const allowed = await callerCanRead(
      checkedCaller,
      loaded.row,
      deps.hasPermission ?? readCallerPermission,
    );
    if (allowed === null) {
      return serviceServerError("Failed to load the document.");
    }
    if (!allowed) return unavailable("not_accessible");

    const deletion = await isBeingDeleted(
      supabase,
      checkedCaller.workspaceId,
      id,
    );
    if (!deletion.ok) return serviceServerError("Failed to load the document.");
    if (deletion.deleting) {
      recentFiles?.dropOthers(owner, null);
      return unavailable("not_accessible");
    }

    const rendition = renditionOf(loaded.row, options);
    if (!rendition.ok) return unavailable(rendition.status);
    recentFiles?.dropOthers(owner, recentItemKey(rendition.rendition));
    return serviceOk({
      lookup: { kind: "readable", rendition: rendition.rendition },
    });
  } catch (error) {
    console.error("[documents.rendition] lookup failed", { error });
    return serviceServerError("Failed to load the document.");
  }
};

type DownloadFailure = ServiceFailure<
  "DOCUMENT_TOO_LARGE" | "FILE_MISSING" | "RENDITION_UNAVAILABLE" | "TIMEOUT"
>;

const storageUnavailable = (): DownloadFailure =>
  serviceFailure(
    503,
    "RENDITION_UNAVAILABLE",
    "The document's file is not available right now. Please try again.",
  );

const downloadFailure = (status: number): DownloadFailure => {
  switch (status) {
    case 404:
      return serviceFailure(
        410,
        "FILE_MISSING",
        "The document's file is missing in the storage.",
      );
    case 413:
      return serviceFailure(
        413,
        "DOCUMENT_TOO_LARGE",
        "This document exceeds processing limits.",
      );
    default:
      return storageUnavailable();
  }
};

/**
 * Reads the rendition's bytes, bounded by the PDF processing limit and the
 * operation deadline. Failures carry no path, bucket or bytes. The bytes are
 * shared with other calls: never write into them.
 */
export const downloadPermittedRendition = async (
  rendition: PermittedRendition,
  options: {
    deadline: OperationDeadline;
    operation: EngineOperation;
    maxBytes?: number;
  },
  deps: PermittedRenditionDeps = {},
): Promise<ServiceResult<{ bytes: Uint8Array }, DownloadFailure["code"]>> => {
  const download = deps.downloadBounded ?? downloadToBufferBounded;
  const maxBytes = options.maxBytes ?? PDF_PROCESSING_MAX_INPUT_BYTES;
  const load = async () => {
    const source = await download({
      logicalBucket: rendition.location.logicalBucket,
      path: rendition.location.path,
      maxBytes,
    });
    if (source.ok) {
      return {
        ok: true as const,
        value: source.buffer as Uint8Array,
        bytes: source.buffer.byteLength,
      };
    }
    console.error("[documents.rendition] download failed", {
      status: source.status,
    });
    return { ok: false as const, failure: downloadFailure(source.status) };
  };
  // A limit of its own must not get a file that another limit let in.
  const recentFiles =
    maxBytes === PDF_PROCESSING_MAX_INPUT_BYTES ? recentFilesOf(deps) : null;

  try {
    const loaded = await runWithinOperationDeadline(options.deadline, {
      operation: options.operation,
      format: "pdf",
      run: () =>
        recentFiles
          ? recentFiles.getOrLoad(
              recentItemKey(rendition),
              recentItemOwner(rendition.workspaceId, rendition.documentId),
              load,
            )
          : load(),
    });
    return loaded.ok ? serviceOk({ bytes: loaded.value }) : loaded.failure;
  } catch (error) {
    const timedOut =
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "deadline_exceeded";
    if (timedOut) {
      return serviceFailure(
        504,
        "TIMEOUT",
        "Reading the document took too long. Please try again.",
      );
    }
    console.error("[documents.rendition] download failed", { error });
    return storageUnavailable();
  }
};

export type RenditionRecheck =
  | { kind: "current" }
  | { kind: "changed" }
  | { kind: "unavailable"; status: RenditionUnavailableStatus };

/**
 * Checks again, after the work and before answering, that the caller still
 * may read the document and that the rendition read is still its current
 * one (no replacement, redaction-replace, reconversion or deletion since).
 */
export const recheckPermittedRendition = async (
  caller: ServiceCaller,
  rendition: PermittedRendition,
  deps: PermittedRenditionDeps = {},
): Promise<ServiceResult<{ recheck: RenditionRecheck }>> => {
  const again = await resolvePermittedRendition(
    caller,
    rendition.documentId,
    deps,
    { pictures: rendition.content === "picture" },
  );
  if (!again.ok) return again;
  const lookup = again.lookup;
  if (lookup.kind === "unavailable") {
    // A document that became unconvertible or unsupported was replaced.
    return serviceOk({
      recheck:
        lookup.status === "not_accessible"
          ? { kind: "unavailable", status: lookup.status }
          : { kind: "changed" },
    });
  }
  const now = lookup.rendition;
  const same =
    now.versionRef === rendition.versionRef &&
    now.rendition === rendition.rendition &&
    now.location.logicalBucket === rendition.location.logicalBucket &&
    now.location.path === rendition.location.path &&
    now.location.storagePath === rendition.location.storagePath &&
    now.location.convertedStoragePath ===
      rendition.location.convertedStoragePath;
  return serviceOk({
    recheck: same ? { kind: "current" } : { kind: "changed" },
  });
};

// ---------------------------------------------------------------------------
// Engine failures of page operations
// ---------------------------------------------------------------------------

export type PageEngineOutcome =
  | { kind: "status"; status: "engine_unsupported" | "unsupported_format" }
  | { kind: "failure"; failure: ServiceFailure; engineFailure: EngineFailure };

const UNREADABLE_DOCUMENT_CODES: ReadonlySet<EngineFailure["code"]> = new Set([
  "unsupported_format",
  "password_protected",
  "malformed_container",
]);

/**
 * Classifies a failed page text or page images call:
 *
 * - `unsupported_feature` (an engine without the operation): status
 *   `engine_unsupported`;
 * - a PDF the engine cannot open (unsupported, password-protected or
 *   malformed): status `unsupported_format`;
 * - limits, deadlines and engine faults: a service failure with the engine's
 *   public message, never its detail.
 */
/**
 * Engine crashes one read may cause before it gives up: each one can fill
 * about 4 GB of memory first. Halving finds one bad page among 2,000 in at most
 * 12 crashes, so this is enough for two.
 */
export const MAX_ENGINE_CRASHES_PER_READ = 24;

/**
 * Whether a call that failed may work with fewer pages: the pages are over an
 * engine limit, or one of them crashed the engine. Every other failure says
 * nothing about the pages. That includes a timeout, because waiting for a busy
 * engine counts toward it.
 */
export const pageBatchProblem = (
  result: unknown,
): "over_limit" | "crash" | null => {
  const parsed = engineFailureSchema.safeParse(result);
  if (!parsed.success) return null;
  if (parsed.data.code === "resource_limit") return "over_limit";
  return parsed.data.code === "trap" ? "crash" : null;
};

export const classifyPageEngineFailure = (
  result: unknown,
  operation: "page_text" | "page_images",
): PageEngineOutcome => {
  const parsed = engineFailureSchema.safeParse(result);
  const failure = parsed.success
    ? parsed.data
    : createEngineFailure({
        code: "internal_error",
        message: "The PDF engine returned an unexpected failure.",
        operation,
        format: "pdf",
      });

  if (failure.code === "unsupported_feature") {
    return { kind: "status", status: "engine_unsupported" };
  }
  if (UNREADABLE_DOCUMENT_CODES.has(failure.code)) {
    return { kind: "status", status: "unsupported_format" };
  }

  const publicFailure = toPublicEngineFailure(failure);
  if (failure.code === "resource_limit") {
    return {
      kind: "failure",
      engineFailure: failure,
      failure: serviceFailure(413, "DOCUMENT_TOO_LARGE", publicFailure.message),
    };
  }
  if (failure.code === "deadline_exceeded") {
    return {
      kind: "failure",
      engineFailure: failure,
      failure: serviceFailure(504, "TIMEOUT", publicFailure.message),
    };
  }
  reportEngineOperationFailure(failure);
  return {
    kind: "failure",
    engineFailure: failure,
    failure: serviceFailure(502, "ENGINE_FAILED", publicFailure.message),
  };
};
