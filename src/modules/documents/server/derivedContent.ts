import "server-only";

import { randomUUID } from "node:crypto";
import { PAGE_READ_REASONS } from "@dockosha/provider-interface";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import {
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { BackgroundJobsDisabledError, enqueueJob } from "@/server/jobs/enqueue";
import type { JobHandler } from "@/server/jobs/types";
import {
  serviceConflict,
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  deleteMany,
  presignGetObject,
  putBuffer,
  type LogicalBucket,
} from "@/server/storage";
import type { Json } from "@/types/generated/supabase";
import {
  recheckPermittedRendition,
  resolvePermittedRendition,
  type DocumentRendition,
  type PermittedRendition,
  type PermittedRenditionDeps,
  type RenditionUnavailableStatus,
} from "@/modules/documents/server/permittedRendition";
import {
  getPageText,
  type DocumentPageText,
  type PageTextAnswer,
  type PageTextDeps,
  type PageTextOptions,
} from "@/modules/documents/server/pageText";
import {
  isVersionRef,
  type VersionRef,
} from "@/modules/documents/server/versionRef";

// Derived content of a document's version (Pre-AI item 18).
//
// Anything computed from one version of a document (page text, later
// recognition or AI results) is stored in `document_derived_content`
// (20261222100600_document_derived_content.sql), bound to the workspace, the
// document, the version reference and the rendition it was read from.
//
// Every read checks, at that moment:
// - the caller's user may read the document now, the document exists in the
//   caller's workspace and no deletion of it is in progress
//   (`resolvePermittedRendition`, item 1's rights helpers);
// - the stored version reference is the document's current one (the SQL
//   read joins the document and recomputes it). A version reference from
//   version history, or one a caller kept from earlier, never reads an older
//   version's content: a reference that is not current answers 409
//   VERSION_CHANGED.
//
// Writes are refused for a version that is no longer current, so a queued
// job that finishes after a replacement or a revoke stores nothing that
// could be served. Blobs are served through a signed URL that lives
// DERIVED_CONTENT_URL_TTL_SECONDS, issued only after the checks; a revoke
// therefore stops a URL within that time, and a replacement or deletion
// stops it as soon as the cleanup removes the blob.
//
// A replacement, redaction-replace, restore, reconversion or deletion
// invalidates the document's rows in the same transaction (database
// trigger); `invalidateDocumentDerivedContent` does the same on request. The
// cleanup job `document.derived.cleanup` removes invalidated rows and their
// blobs, one workspace at a time, and never touches another workspace.

/** A derived blob's signed URL lives this long. */
export const DERIVED_CONTENT_URL_TTL_SECONDS = 60;

/** The largest JSON payload stored (the table allows 8 MiB). */
export const DERIVED_CONTENT_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

/** The largest blob stored. */
export const DERIVED_CONTENT_MAX_BLOB_BYTES = 64 * 1024 * 1024;

export const DERIVED_CONTENT_CLEANUP_JOB_TYPE = "document.derived.cleanup";

/** Rows and blobs one cleanup round handles. */
const CLEANUP_BATCH_SIZE = 500;

/** Rounds an inline cleanup runs when background jobs are switched off. */
const INLINE_CLEANUP_MAX_ROUNDS = 4;

/**
 * Kind of the page text cache (item 16's `getPageText` answers). Raise the
 * number when the engine's rules for visible text change. Text stored under
 * the old `page_text` can hold words a reader cannot see, so it is never read.
 */
export const PAGE_TEXT_DERIVED_KIND = "page_text_2";

const KIND_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DerivedContentInvalidationReason =
  "replaced" | "deleted" | "superseded" | "stale" | "requested";

export type DerivedContentKey = {
  /** Lower-case letters, digits, dots, dashes and underscores. */
  kind: string;
  /** Distinguishes items of one kind (for example a page range). */
  itemKey?: string;
};

export type DerivedContentBody =
  | { type: "json"; payload: Json }
  | {
      type: "blob";
      contentType: string | null;
      sizeBytes: number | null;
      /** Signed, short-lived. Never stored or logged. */
      url: string;
      expiresAt: string;
    };

export type DerivedContentItem = {
  id: string;
  versionRef: VersionRef;
  rendition: DocumentRendition;
  kind: string;
  itemKey: string;
  createdAt: string;
  body: DerivedContentBody;
};

export type DerivedContentRead =
  | { status: "ok"; item: DerivedContentItem }
  /** Nothing stored for the current version. */
  | { status: "missing"; versionRef: VersionRef; rendition: DocumentRendition }
  | { status: RenditionUnavailableStatus };

export type DerivedContentWriteBody =
  | { type: "json"; payload: Json }
  | { type: "blob"; bytes: Uint8Array; contentType: string };

// ---------------------------------------------------------------------------
// Database (narrow local schema: the generated types are regenerated once at
// integration)
// ---------------------------------------------------------------------------

type DerivedContentDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      put_document_derived_content: {
        Args: {
          p_workspace_id: string;
          p_document_id: string;
          p_version_ref: string;
          p_rendition: string;
          p_source_path: string;
          p_kind: string;
          p_item_key: string;
          p_payload: Json | null;
          p_blob_bucket: string | null;
          p_blob_path: string | null;
          p_blob_content_type: string | null;
          p_blob_bytes: number | null;
        };
        Returns: Json;
      };
      get_document_derived_content: {
        Args: {
          p_workspace_id: string;
          p_document_id: string;
          p_version_ref: string;
          p_rendition: string;
          p_kind: string;
          p_item_key: string;
        };
        Returns: Json;
      };
      invalidate_document_derived_content: {
        Args: {
          p_workspace_id: string;
          p_document_id: string;
          p_reason: string;
        };
        Returns: number;
      };
      prune_document_derived_content: {
        Args: { p_workspace_id: string; p_limit: number };
        Returns: Json;
      };
      delete_document_derived_content_rows: {
        Args: { p_workspace_id: string; p_ids: string[] };
        Returns: number;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

type DerivedContentClient = SupabaseClient<DerivedContentDatabase>;

const derivedContentClient = (): DerivedContentClient =>
  createSupabaseServiceClient() as unknown as DerivedContentClient;

const DERIVED_BUCKETS = [
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
] as const;

type DerivedBucket = (typeof DERIVED_BUCKETS)[number];

const derivedBucketSchema = z.enum(DERIVED_BUCKETS);

const storedItemSchema = z.object({
  id: z.string().uuid(),
  versionRef: z.string().refine(isVersionRef),
  rendition: z.enum(["original", "converted"]),
  kind: z.string(),
  itemKey: z.string(),
  payload: z.unknown().nullable(),
  blobBucket: derivedBucketSchema.nullable(),
  blobPath: z.string().nullable(),
  blobContentType: z.string().nullable(),
  blobBytes: z.number().nullable(),
  createdAt: z.string(),
});

const putAnswerSchema = z.union([
  z.object({ ok: z.literal(true), id: z.string().uuid() }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["NOT_FOUND", "VERSION_CHANGED", "CONFLICT", "INVALID_INPUT"]),
  }),
]);

const pruneAnswerSchema = z.object({
  deletedRows: z.number().int().nonnegative(),
  blobs: z.array(
    z.object({
      id: z.string().uuid(),
      bucket: derivedBucketSchema,
      path: z.string().min(1),
    }),
  ),
  more: z.boolean(),
});

export type DerivedContentDeps = PermittedRenditionDeps & {
  createDerivedClient?: () => DerivedContentClient;
  presign?: typeof presignGetObject;
  put?: typeof putBuffer;
  remove?: typeof deleteMany;
  now?: () => number;
};

const keySchema = z
  .object({
    kind: z.string().regex(KIND_PATTERN),
    itemKey: z.string().max(200).optional(),
  })
  .strict();

const derivedBucketFor = (rendition: PermittedRendition): DerivedBucket =>
  rendition.dataRoomId
    ? DATA_ROOM_CONVERTED_BUCKET_NAME
    : CONVERTED_STORAGE_BUCKET_NAME;

const derivedBlobPath = (rendition: PermittedRendition, kind: string): string =>
  `workspaces/${rendition.workspaceId.toLowerCase()}/derived-content/${rendition.documentId.toLowerCase()}/${rendition.versionRef}/${kind}/${randomUUID()}`;

const versionChanged = () =>
  serviceConflict(
    "The document has changed since this content was made.",
    "VERSION_CHANGED",
  );

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const loadStoredItem = async (
  client: DerivedContentClient,
  rendition: PermittedRendition,
  key: { kind: string; itemKey: string },
): Promise<
  { ok: true; item: z.infer<typeof storedItemSchema> | null } | { ok: false }
> => {
  const { data, error } = await client.rpc("get_document_derived_content", {
    p_workspace_id: rendition.workspaceId,
    p_document_id: rendition.documentId,
    p_version_ref: rendition.versionRef,
    p_rendition: rendition.rendition,
    p_kind: key.kind,
    p_item_key: key.itemKey,
  });
  if (error) {
    console.error("[documents.derived] read failed", { error });
    return { ok: false };
  }
  if (data === null || data === undefined) return { ok: true, item: null };
  const parsed = storedItemSchema.safeParse(data);
  if (!parsed.success) {
    console.error("[documents.derived] unexpected stored item shape");
    return { ok: false };
  }
  return { ok: true, item: parsed.data };
};

/**
 * One stored item of the document's current version, for the caller's
 * user. `versionRef`, when given, must be the current one (409
 * VERSION_CHANGED otherwise): a reference from history never reads an older
 * version. A blob comes back as a signed URL valid for
 * DERIVED_CONTENT_URL_TTL_SECONDS.
 */
export const readDerivedContent = async (
  caller: ServiceCaller,
  input: { documentId: string; versionRef?: string } & DerivedContentKey,
  deps: DerivedContentDeps = {},
): Promise<ServiceResult<{ read: DerivedContentRead }>> => {
  const key = keySchema.safeParse({
    kind: input.kind,
    itemKey: input.itemKey,
  });
  if (!key.success) return serviceInvalidInput("The content key is not valid.");
  if (input.versionRef !== undefined && !isVersionRef(input.versionRef)) {
    return serviceInvalidInput("The version reference is not valid.");
  }

  const resolved = await resolvePermittedRendition(
    caller,
    input.documentId,
    deps,
  );
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return serviceOk({ read: { status: resolved.lookup.status } });
  }
  const rendition = resolved.lookup.rendition;
  if (
    input.versionRef !== undefined &&
    input.versionRef !== rendition.versionRef
  ) {
    return versionChanged();
  }

  try {
    const client = (deps.createDerivedClient ?? derivedContentClient)();
    const loaded = await loadStoredItem(client, rendition, {
      kind: key.data.kind,
      itemKey: key.data.itemKey ?? "",
    });
    if (!loaded.ok) return serviceServerError("Failed to read the content.");
    const stored = loaded.item;
    if (!stored) {
      return serviceOk({
        read: {
          status: "missing",
          versionRef: rendition.versionRef,
          rendition: rendition.rendition,
        },
      });
    }

    let body: DerivedContentBody;
    if (stored.blobPath && stored.blobBucket) {
      const now = (deps.now ?? Date.now)();
      const url = await (deps.presign ?? presignGetObject)({
        logicalBucket: stored.blobBucket,
        path: stored.blobPath,
        expiresInSeconds: DERIVED_CONTENT_URL_TTL_SECONDS,
        responseContentType: stored.blobContentType ?? undefined,
      });
      body = {
        type: "blob",
        contentType: stored.blobContentType,
        sizeBytes: stored.blobBytes,
        url,
        expiresAt: new Date(
          now + DERIVED_CONTENT_URL_TTL_SECONDS * 1000,
        ).toISOString(),
      };
      // The URL is handed out only if the caller may still read the
      // document and the version is still current after it was made.
      const recheck = await recheckPermittedRendition(caller, rendition, deps);
      if (!recheck.ok) return recheck;
      if (recheck.recheck.kind === "unavailable") {
        return serviceOk({ read: { status: recheck.recheck.status } });
      }
      if (recheck.recheck.kind === "changed") return versionChanged();
    } else {
      body = { type: "json", payload: (stored.payload ?? null) as Json };
    }

    return serviceOk({
      read: {
        status: "ok",
        item: {
          id: stored.id,
          versionRef: stored.versionRef,
          rendition: stored.rendition,
          kind: stored.kind,
          itemKey: stored.itemKey,
          createdAt: stored.createdAt,
          body,
        },
      },
    });
  } catch (error) {
    console.error("[documents.derived] read failed", { error });
    return serviceServerError("Failed to read the content.");
  }
};

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Stores one item computed from `rendition` (as `resolvePermittedRendition`
 * gave it) for the caller. Checks again that the caller may read the
 * document and that the rendition is still current; the database refuses
 * the write if the version changed in between (409 VERSION_CHANGED). A blob
 * is uploaded under the document's derived-content prefix first and removed
 * again when the write is refused.
 */
export const writeDerivedContent = async (
  caller: ServiceCaller,
  rendition: PermittedRendition,
  key: DerivedContentKey,
  content: DerivedContentWriteBody,
  deps: DerivedContentDeps = {},
): Promise<ServiceResult<{ id: string }>> => {
  const parsedKey = keySchema.safeParse({
    kind: key.kind,
    itemKey: key.itemKey,
  });
  if (!parsedKey.success) {
    return serviceInvalidInput("The content key is not valid.");
  }
  const itemKey = parsedKey.data.itemKey ?? "";

  if (content.type === "json") {
    const size = Buffer.byteLength(JSON.stringify(content.payload), "utf8");
    if (size > DERIVED_CONTENT_MAX_PAYLOAD_BYTES) {
      return serviceFailure(
        413,
        "CONTENT_TOO_LARGE",
        "The content is too large to store.",
      );
    }
  } else if (
    content.bytes.byteLength > DERIVED_CONTENT_MAX_BLOB_BYTES ||
    content.contentType.length === 0 ||
    content.contentType.length > 120
  ) {
    return serviceInvalidInput("The content is too large or has no type.");
  }

  const recheck = await recheckPermittedRendition(caller, rendition, deps);
  if (!recheck.ok) return recheck;
  if (recheck.recheck.kind === "unavailable") {
    return serviceFailure(404, "NOT_FOUND", "Not found");
  }
  if (recheck.recheck.kind === "changed") return versionChanged();

  const client = (deps.createDerivedClient ?? derivedContentClient)();
  let blob: { bucket: DerivedBucket; path: string } | null = null;
  try {
    if (content.type === "blob") {
      blob = {
        bucket: derivedBucketFor(rendition),
        path: derivedBlobPath(rendition, parsedKey.data.kind),
      };
      const uploaded = await (deps.put ?? putBuffer)({
        logicalBucket: blob.bucket,
        path: blob.path,
        body: content.bytes,
        contentType: content.contentType,
        cacheControl: "private, max-age=0, no-store",
      });
      if (!uploaded.ok) {
        console.error("[documents.derived] blob upload failed", {
          status: uploaded.status,
        });
        return serviceFailure(
          503,
          "STORAGE_UNAVAILABLE",
          "File storage is not available. Try again shortly.",
        );
      }
    }

    const { data, error } = await client.rpc("put_document_derived_content", {
      p_workspace_id: rendition.workspaceId,
      p_document_id: rendition.documentId,
      p_version_ref: rendition.versionRef,
      p_rendition: rendition.rendition,
      p_source_path: rendition.location.path,
      p_kind: parsedKey.data.kind,
      p_item_key: itemKey,
      p_payload: content.type === "json" ? content.payload : null,
      p_blob_bucket: blob?.bucket ?? null,
      p_blob_path: blob?.path ?? null,
      p_blob_content_type: content.type === "blob" ? content.contentType : null,
      p_blob_bytes: content.type === "blob" ? content.bytes.byteLength : null,
    });
    const answer = error ? null : putAnswerSchema.safeParse(data);
    if (!answer || !answer.success) {
      console.error("[documents.derived] write failed", { error });
      await removeBlob(blob, deps);
      return serviceServerError("Failed to store the content.");
    }
    if (!answer.data.ok) {
      await removeBlob(blob, deps);
      switch (answer.data.code) {
        case "NOT_FOUND":
          return serviceFailure(404, "NOT_FOUND", "Not found");
        case "VERSION_CHANGED":
          return versionChanged();
        case "CONFLICT":
          return serviceConflict(
            "The content was stored by another request at the same time.",
          );
        case "INVALID_INPUT":
          return serviceInvalidInput("The content is not valid.");
      }
    }
    return serviceOk({ id: answer.data.id });
  } catch (error) {
    console.error("[documents.derived] write failed", { error });
    await removeBlob(blob, deps);
    return serviceServerError("Failed to store the content.");
  }
};

const removeBlob = async (
  blob: { bucket: DerivedBucket; path: string } | null,
  deps: DerivedContentDeps,
): Promise<void> => {
  if (!blob) return;
  try {
    const removed = await (deps.remove ?? deleteMany)({
      keys: [{ logicalBucket: blob.bucket, path: blob.path }],
    });
    if (!removed.ok) {
      console.error("[documents.derived] orphan blob not removed", {
        status: removed.status,
      });
    }
  } catch (error) {
    console.error("[documents.derived] orphan blob not removed", { error });
  }
};

// ---------------------------------------------------------------------------
// Page text, cached
// ---------------------------------------------------------------------------

const cachedPageSchema: z.ZodType<DocumentPageText> = z.object({
  pageIndex: z.number().int().nonnegative(),
  text: z.string(),
  hasVisibleText: z.boolean(),
  imageOnly: z.boolean(),
  needsRecognition: z.boolean(),
  reason: z.enum(PAGE_READ_REASONS).nullable(),
  hasCommentText: z.boolean(),
  empty: z.boolean(),
  width: z.number(),
  height: z.number(),
  rotation: z.union([
    z.literal(0),
    z.literal(90),
    z.literal(180),
    z.literal(270),
  ]),
  omittedCharacters: z.number().int().nonnegative(),
  failure: z.enum(["unsupported", "too_large", "unreadable"]).nullable(),
});

const cachedPageTextSchema = z.object({
  status: z.enum(["ok", "image_only_pages"]),
  versionRef: z.string().refine(isVersionRef),
  rendition: z.enum(["original", "converted"]),
  pageCount: z.number().int().nonnegative(),
  pages: z.array(cachedPageSchema),
});

const pageTextItemKey = (options: PageTextOptions): string =>
  options.pages ? `pages:${options.pages.from}-${options.pages.to}` : "all";

/**
 * `getPageText` (item 16) with the answer kept as derived content of the
 * current version. A stored answer is served only after the same checks as
 * any derived read (access now, document present and not being deleted,
 * version current); otherwise the text is read again and stored. Only
 * complete `ok` and `image_only_pages` answers are stored.
 */
export const getPageTextCached = async (
  caller: ServiceCaller,
  documentId: string,
  options: PageTextOptions = {},
  deps: PageTextDeps & DerivedContentDeps = {},
): Promise<ServiceResult<{ text: PageTextAnswer }>> => {
  const resolved = await resolvePermittedRendition(caller, documentId, deps);
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return serviceOk({ text: { status: resolved.lookup.status } });
  }
  const rendition = resolved.lookup.rendition;
  const itemKey = pageTextItemKey(options);

  try {
    const client = (deps.createDerivedClient ?? derivedContentClient)();
    const loaded = await loadStoredItem(client, rendition, {
      kind: PAGE_TEXT_DERIVED_KIND,
      itemKey,
    });
    if (loaded.ok && loaded.item && loaded.item.payload !== null) {
      const cached = cachedPageTextSchema.safeParse(loaded.item.payload);
      if (
        cached.success &&
        cached.data.versionRef === rendition.versionRef &&
        cached.data.rendition === rendition.rendition
      ) {
        return serviceOk({ text: cached.data });
      }
    }
  } catch (error) {
    // A cache that cannot be read only costs a fresh read.
    console.error("[documents.derived] page text cache read failed", {
      error,
    });
  }

  const fresh = await getPageText(caller, documentId, options, deps);
  if (!fresh.ok) return fresh;
  const answer = fresh.text;
  if (
    (answer.status === "ok" || answer.status === "image_only_pages") &&
    answer.versionRef === rendition.versionRef &&
    answer.rendition === rendition.rendition
  ) {
    const stored = await writeDerivedContent(
      caller,
      rendition,
      { kind: PAGE_TEXT_DERIVED_KIND, itemKey },
      { type: "json", payload: answer as unknown as Json },
      deps,
    );
    if (!stored.ok && stored.code !== "VERSION_CHANGED") {
      console.error("[documents.derived] page text not cached", {
        code: stored.code,
      });
    }
  }
  return fresh;
};

// ---------------------------------------------------------------------------
// Invalidation and cleanup
// ---------------------------------------------------------------------------

/**
 * Marks every stored item of the document (all versions) invalidated, so
 * nothing of it is served again until it is computed anew. Never throws;
 * false when it could not be recorded (the database trigger already covers
 * replacements, reconversions and deletions).
 */
export const invalidateDocumentDerivedContent = async (
  params: {
    workspaceId: string;
    documentId: string;
    reason: DerivedContentInvalidationReason;
  },
  deps: Pick<DerivedContentDeps, "createDerivedClient"> = {},
): Promise<boolean> => {
  if (
    !UUID_PATTERN.test(params.workspaceId) ||
    !UUID_PATTERN.test(params.documentId)
  ) {
    return false;
  }
  try {
    const client = (deps.createDerivedClient ?? derivedContentClient)();
    const { error } = await client.rpc("invalidate_document_derived_content", {
      p_workspace_id: params.workspaceId.toLowerCase(),
      p_document_id: params.documentId.toLowerCase(),
      p_reason: params.reason,
    });
    if (error) {
      console.error("[documents.derived] invalidation failed", { error });
      return false;
    }
    return true;
  } catch (error) {
    console.error("[documents.derived] invalidation failed", { error });
    return false;
  }
};

export type DerivedContentCleanupRound = {
  deletedRows: number;
  deletedBlobs: number;
  more: boolean;
};

/**
 * One cleanup round for one workspace: marks its stale rows, deletes rows
 * without a blob, deletes the listed blobs and then their rows. Rows whose
 * blob could not be deleted stay for the next round. Throws on a database
 * error; the storage error case returns `storageFailed`.
 */
export const runDerivedContentCleanupRound = async (
  workspaceId: string,
  deps: Pick<DerivedContentDeps, "createDerivedClient" | "remove"> = {},
): Promise<DerivedContentCleanupRound & { storageFailed: boolean }> => {
  if (!UUID_PATTERN.test(workspaceId)) {
    throw new Error("Invalid workspace id");
  }
  const workspace = workspaceId.toLowerCase();
  const client = (deps.createDerivedClient ?? derivedContentClient)();
  const pruned = await client.rpc("prune_document_derived_content", {
    p_workspace_id: workspace,
    p_limit: CLEANUP_BATCH_SIZE,
  });
  if (pruned.error) throw new Error("prune_document_derived_content failed");
  const answer = pruneAnswerSchema.parse(pruned.data);

  // Blobs outside this workspace's derived prefix are never deleted.
  const prefix = `workspaces/${workspace}/derived-content/`;
  const blobs = answer.blobs.filter((blob) => blob.path.startsWith(prefix));
  let deletedBlobs = 0;
  let storageFailed = false;
  if (blobs.length > 0) {
    const removed = await (deps.remove ?? deleteMany)({
      keys: blobs.map((blob) => ({
        logicalBucket: blob.bucket as LogicalBucket,
        path: blob.path,
      })),
    });
    if (!removed.ok) {
      storageFailed = true;
    } else {
      deletedBlobs = blobs.length;
      const deleted = await client.rpc("delete_document_derived_content_rows", {
        p_workspace_id: workspace,
        p_ids: blobs.map((blob) => blob.id),
      });
      if (deleted.error) {
        throw new Error("delete_document_derived_content_rows failed");
      }
    }
  }
  return {
    deletedRows: answer.deletedRows + (storageFailed ? 0 : blobs.length),
    deletedBlobs,
    more: answer.more,
    storageFailed,
  };
};

const cleanupPayloadSchema = z
  .object({ workspaceId: z.string().regex(UUID_PATTERN) })
  .strict();

type DerivedContentCleanupPayload = z.infer<typeof cleanupPayloadSchema>;

type DerivedContentCleanupProgress = {
  rounds: number;
  deletedRows: number;
  deletedBlobs: number;
};

/**
 * Core job `document.derived.cleanup`: removes invalidated and stale derived
 * rows and their blobs for the one workspace in its payload. No caller may
 * read or cancel it (no `canAccess`).
 */
export const derivedContentCleanupJobHandler: JobHandler<
  DerivedContentCleanupPayload,
  DerivedContentCleanupProgress
> = {
  type: DERIVED_CONTENT_CLEANUP_JOB_TYPE,
  payloadSchema: cleanupPayloadSchema,
  maxAttempts: 8,

  async runStep({ payload, progress }) {
    const before: DerivedContentCleanupProgress = progress ?? {
      rounds: 0,
      deletedRows: 0,
      deletedBlobs: 0,
    };
    let round: Awaited<ReturnType<typeof runDerivedContentCleanupRound>>;
    try {
      round = await runDerivedContentCleanupRound(payload.workspaceId);
    } catch (error) {
      console.error("[documents.derived] cleanup round failed", { error });
      return { kind: "retry", code: "storage_unavailable" };
    }
    if (round.storageFailed) {
      return { kind: "retry", code: "storage_unavailable" };
    }
    const after: DerivedContentCleanupProgress = {
      rounds: before.rounds + 1,
      deletedRows: before.deletedRows + round.deletedRows,
      deletedBlobs: before.deletedBlobs + round.deletedBlobs,
    };
    return round.more
      ? { kind: "continue", progress: after }
      : { kind: "done", progress: after };
  },
};

/**
 * Asks for a cleanup of the workspace's derived content: enqueues (or
 * restarts) the workspace's cleanup job. While background jobs are switched
 * off it runs a few rounds inline instead. Never throws.
 */
export const requestDerivedContentCleanup = async (
  workspaceId: string,
): Promise<void> => {
  if (!UUID_PATTERN.test(workspaceId)) return;
  const workspace = workspaceId.toLowerCase();
  try {
    await enqueueJob({
      type: DERIVED_CONTENT_CLEANUP_JOB_TYPE,
      workspaceId: workspace,
      payload: { workspaceId: workspace },
      actor: { type: "system", ref: "documents.derived_content" },
      idempotencyKey: `derived-content-cleanup:${workspace}`,
      restartFinished: true,
    });
    return;
  } catch (error) {
    if (!(error instanceof BackgroundJobsDisabledError)) {
      console.error("[documents.derived] cleanup not scheduled", { error });
      return;
    }
  }
  try {
    for (let round = 0; round < INLINE_CLEANUP_MAX_ROUNDS; round += 1) {
      const result = await runDerivedContentCleanupRound(workspace);
      if (result.storageFailed || !result.more) return;
    }
  } catch (error) {
    console.error("[documents.derived] inline cleanup failed", { error });
  }
};
