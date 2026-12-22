import "server-only";

import { createHash } from "node:crypto";
import type {
  ExtensionDocument,
  ExtensionDocumentContent,
  ExtensionDocumentListInput,
  ExtensionDocumentVersion,
  ExtensionRendition,
  ServicePage,
  ServicePageRequest,
} from "@dockosha/extension-api";
import { z } from "zod";
import {
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import { isCompletedConversionEligibleExtension } from "@/lib/fileTypes";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  callerHasPermission,
  parseServiceCaller,
  serviceConflict,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  decodeServiceCursor,
  encodeServiceCursor,
  servicePageRequestSchema,
  toIsoTimestamp,
  toServicePage,
} from "@/server/servicePaging";
import {
  headObject,
  presignGetObject,
  type LogicalBucket,
} from "@/server/storage";
import { getMimeType, sanitizeFileName } from "@/server/storage/downloadUtils";
import {
  evaluateWorkspaceBandwidthLimit,
  trackWorkspaceBandwidth,
} from "@/server/workspaceUsage";

// Documents for an explicit caller (Pre-AI, items 9 and 10; item 1's gaps A
// and B).
//
// Every function takes a `ServiceCaller` (src/server/serviceCaller.ts) and
// answers a service result; none throws for an expected refusal. Rights are
// checked here for the caller's user with item 1's helpers on every call:
// "doc read" is `data_room.read` on the document's room when it is in one,
// else `workspace_documents.read`. `/api/storage/file` and the version
// history route check membership only, so neither is reused. A document the
// user cannot read answers NOT_FOUND exactly like a missing one.
//
// The SQL side is supabase/migrations/20261222100250_room_document_services.sql.
// The shapes are those of `ExtensionDocumentsService` in
// packages/extension-api/src/index.ts.

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DOCUMENT_LIST_CURSOR = "documents";
const VERSION_LIST_CURSOR = "document_versions";

/** How long a content URL stays valid; the app's file proxy signs for as long. */
const CONTENT_URL_TTL_SECONDS = 5 * 60;

const idSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

// ---------------------------------------------------------------------------
// Version reference
// ---------------------------------------------------------------------------

/**
 * Plan v1's version reference of a document's current file:
 * `"dv_" + first 32 hex of sha256(workspaceId:documentId:storage_path)`. It
 * changes on every replacement and redaction-replace.
 *
 * Item 18 owns `src/modules/documents/server/versionRef.ts`; once it lands,
 * this function should call it (the rule is the same).
 */
const documentVersionRef = (document: {
  workspace_id: string;
  id: string;
  storage_path: string;
}): string =>
  `dv_${createHash("sha256")
    .update(`${document.workspace_id}:${document.id}:${document.storage_path}`)
    .digest("hex")
    .slice(0, 32)}`;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

type DocumentServiceFunction =
  "service_list_documents" | "service_list_document_versions";

type DocumentServiceClient = {
  rpc: (
    fn: DocumentServiceFunction,
    args: Record<string, unknown>,
  ) => PromiseLike<{
    data: unknown;
    error: { code?: string; message?: string } | null;
  }>;
};

const documentServiceClient = (): DocumentServiceClient =>
  createSupabaseServiceClient() as unknown as DocumentServiceClient;

const DOCUMENT_COLUMNS =
  "id,workspace_id,data_room_id,folder_id,title,file_type,size_bytes,num_pages,conversion_status,storage_path,converted_storage_path,created_by,created_at,updated_at";

const documentRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  data_room_id: z.string().nullable(),
  folder_id: z.string().nullable(),
  title: z.string(),
  file_type: z.string(),
  size_bytes: z.number(),
  num_pages: z.number().nullable(),
  conversion_status: z.string(),
  storage_path: z.string(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

type DocumentRow = z.infer<typeof documentRowSchema>;

const documentWithRenditionSchema = documentRowSchema.extend({
  converted_storage_path: z.string().nullable(),
});

type DocumentWithRendition = z.infer<typeof documentWithRenditionSchema>;

const toExtensionDocument = (row: DocumentRow): ExtensionDocument => ({
  id: row.id,
  workspaceId: row.workspace_id,
  dataRoomId: row.data_room_id,
  folderId: row.folder_id,
  title: row.title,
  fileType: row.file_type,
  sizeBytes: row.size_bytes,
  numPages: row.num_pages,
  conversionStatus: row.conversion_status,
  versionRef: documentVersionRef(row),
  createdBy: row.created_by,
  createdAt: toIsoTimestamp(row.created_at),
  updatedAt: toIsoTimestamp(row.updated_at),
});

const logFailure = (
  operation: string,
  caller: ServiceCaller,
  details: Record<string, unknown>,
): void => {
  console.error(`[document-service] ${operation} failed`, {
    workspaceId: caller.workspaceId,
    ...details,
  });
};

const pageInput = (
  input: unknown,
): ServiceResult<{ limit: number; cursor: string | null }> => {
  const parsed = servicePageRequestSchema.safeParse(input ?? {});
  if (!parsed.success) {
    return serviceInvalidInput(
      "limit must be a whole number from 1 to 200, and cursor the nextCursor of a previous page.",
    );
  }
  return serviceOk(parsed.data);
};

const invalidCursor = (): ServiceFailure<"INVALID_INPUT"> =>
  serviceInvalidInput("The cursor is not valid for this list.");

/** Doc read for a place: a room, or the workspace's own documents. */
const canReadPlace = (
  caller: ServiceCaller,
  dataRoomId: string | null,
): Promise<boolean> =>
  dataRoomId
    ? callerHasPermission(caller, {
        kind: "data_room.read",
        roomId: dataRoomId,
      })
    : callerHasPermission(caller, { kind: "workspace_documents.read" });

/**
 * A document of the caller's workspace that the caller's user may read.
 * NOT_FOUND for a missing document and for one the user may not read.
 */
const readableDocument = async (
  caller: ServiceCaller,
  documentId: string,
): Promise<ServiceResult<{ document: DocumentWithRendition }>> => {
  const supabase = createSupabaseServiceClient();
  const { data, error } = await supabase
    .from("documents")
    .select(DOCUMENT_COLUMNS)
    .eq("id", documentId)
    .eq("workspace_id", caller.workspaceId)
    .maybeSingle();
  if (error) {
    logFailure("document read", caller, { documentId, error });
    return serviceServerError();
  }
  if (!data) return serviceNotFound();
  const row = documentWithRenditionSchema.safeParse(data);
  if (!row.success) {
    logFailure("document read", caller, {
      documentId,
      issues: row.error.issues,
    });
    return serviceServerError();
  }
  if (!(await canReadPlace(caller, row.data.data_room_id))) {
    return serviceNotFound();
  }
  return serviceOk({ document: row.data });
};

const documentIdInputSchema = z.object({ documentId: idSchema });

// ---------------------------------------------------------------------------
// listDocuments
// ---------------------------------------------------------------------------

const listInputSchema = z.object({
  location: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("workspace") }),
    z.object({ kind: z.literal("data_room"), dataRoomId: idSchema }),
  ]),
  folderId: idSchema.nullable().optional(),
});

/**
 * The documents of one place, ordered by `(createdAt, id)`: the workspace's
 * own documents (`location.kind = "workspace"`, needs
 * `workspace_documents.read`, FORBIDDEN otherwise) or one room's (needs
 * `data_room.read`, NOT_FOUND otherwise). `folderId` narrows to one folder of
 * that place (NOT_FOUND when it is not one); null gives the top level only;
 * omitted gives every folder.
 */
export const listDocuments = async (
  caller: ServiceCaller,
  input: ExtensionDocumentListInput,
): Promise<ServiceResult<{ page: ServicePage<ExtensionDocument> }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const parsed = listInputSchema.safeParse(input);
  if (!parsed.success) {
    return serviceInvalidInput(
      'location must be { kind: "workspace" } or { kind: "data_room", dataRoomId }, and folderId a folder id, null or absent.',
    );
  }
  const { location, folderId } = parsed.data;
  const dataRoomId = location.kind === "data_room" ? location.dataRoomId : null;

  const paging = pageInput({ limit: input.limit, cursor: input.cursor });
  if (!paging.ok) return paging;
  const folderScope =
    folderId === undefined ? "any" : folderId === null ? "top" : "folder";
  const scope = `${dataRoomId ?? "workspace"}:${folderId ?? folderScope}`;
  const after = paging.cursor
    ? decodeServiceCursor(DOCUMENT_LIST_CURSOR, scope, paging.cursor)
    : null;
  if (paging.cursor && !after) return invalidCursor();

  try {
    if (!(await canReadPlace(who, dataRoomId))) {
      return dataRoomId
        ? serviceNotFound()
        : serviceForbidden(
            "You do not have access to this workspace's documents.",
          );
    }

    if (folderId) {
      const supabase = createSupabaseServiceClient();
      let folderQuery = supabase
        .from("folders")
        .select("id")
        .eq("id", folderId)
        .eq("workspace_id", who.workspaceId);
      folderQuery = dataRoomId
        ? folderQuery.eq("data_room_id", dataRoomId)
        : folderQuery.is("data_room_id", null);
      const folder = await folderQuery.maybeSingle();
      if (folder.error) {
        logFailure("document list folder", who, {
          folderId,
          error: folder.error,
        });
        return serviceServerError();
      }
      if (!folder.data) return serviceNotFound();
    }

    const { data, error } = await documentServiceClient().rpc(
      "service_list_documents",
      {
        p_workspace_id: who.workspaceId,
        p_data_room_id: dataRoomId,
        p_folder_scope: folderScope,
        p_folder_id: folderId ?? null,
        p_after_created_at: after?.at ?? null,
        p_after_id: after?.id ?? null,
        p_limit: paging.limit + 1,
      },
    );
    if (error) {
      logFailure("document list", who, {
        dataRoomId,
        code: error.code,
        message: error.message,
      });
      return serviceServerError();
    }
    const rows = z.array(documentRowSchema).safeParse(data ?? []);
    if (!rows.success) {
      logFailure("document list", who, {
        dataRoomId,
        issues: rows.error.issues,
      });
      return serviceServerError();
    }
    return serviceOk({
      page: toServicePage(rows.data, paging.limit, {
        kind: DOCUMENT_LIST_CURSOR,
        scope,
        position: (row) => ({ at: row.created_at, id: row.id }),
        item: toExtensionDocument,
      }),
    });
  } catch (error) {
    logFailure("document list", who, { dataRoomId, error });
    return serviceServerError();
  }
};

// ---------------------------------------------------------------------------
// getDocument
// ---------------------------------------------------------------------------

/** One document's metadata; NOT_FOUND unless the caller's user may read it. */
export const getDocument = async (
  caller: ServiceCaller,
  input: { documentId: string },
): Promise<ServiceResult<{ document: ExtensionDocument }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const parsed = documentIdInputSchema.safeParse(input);
  if (!parsed.success) return serviceNotFound();

  try {
    const found = await readableDocument(who, parsed.data.documentId);
    if (!found.ok) return found;
    return serviceOk({ document: toExtensionDocument(found.document) });
  } catch (error) {
    logFailure("document get", who, { error });
    return serviceServerError();
  }
};

// ---------------------------------------------------------------------------
// listDocumentVersions
// ---------------------------------------------------------------------------

const versionRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  file_type: z.string(),
  size_bytes: z.number(),
  state: z.enum(["available", "pruned"]),
  became_current_at: z.string(),
  replaced_at: z.string(),
});

// The first page starts with the current version. A cursor that points just
// past it (no previous version listed yet) carries this position.
const AFTER_CURRENT_POSITION = {
  at: "9999-12-31T23:59:59.999999+00:00",
  id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
};

/**
 * Metadata of a document's versions, as the app's version history lists
 * them: the current version first (`current: true`, with its `versionRef`),
 * then previous versions newest first, kept (`available`) or pruned. Old
 * versions carry no reference and give no access to content. Needs doc read;
 * NOT_FOUND otherwise.
 */
export const listDocumentVersions = async (
  caller: ServiceCaller,
  input: { documentId: string } & ServicePageRequest,
): Promise<ServiceResult<{ page: ServicePage<ExtensionDocumentVersion> }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const parsed = documentIdInputSchema.safeParse(input);
  if (!parsed.success) return serviceNotFound();
  const documentId = parsed.data.documentId;

  const paging = pageInput({ limit: input.limit, cursor: input.cursor });
  if (!paging.ok) return paging;
  const before = paging.cursor
    ? decodeServiceCursor(VERSION_LIST_CURSOR, documentId, paging.cursor)
    : null;
  if (paging.cursor && !before) return invalidCursor();

  try {
    const found = await readableDocument(who, documentId);
    if (!found.ok) return found;
    const document = found.document;

    const items: ExtensionDocumentVersion[] = [];
    let previousLimit = paging.limit;
    const supabase = createSupabaseServiceClient();

    if (!before) {
      // The current file became current at the latest replacement, or when
      // the document was created.
      const latest = await supabase
        .from("document_versions")
        .select("replaced_at")
        .eq("document_id", documentId)
        .eq("workspace_id", who.workspaceId)
        .order("replaced_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latest.error) {
        logFailure("version list", who, { documentId, error: latest.error });
        return serviceServerError();
      }
      items.push({
        id: null,
        current: true,
        versionRef: documentVersionRef(document),
        title: document.title,
        fileType: document.file_type,
        sizeBytes: document.size_bytes,
        createdAt: toIsoTimestamp(
          latest.data?.replaced_at ?? document.created_at,
        ),
        replacedAt: null,
        state: "current",
      });
      previousLimit -= 1;
    }

    const position = before ?? AFTER_CURRENT_POSITION;
    const { data, error } = await documentServiceClient().rpc(
      "service_list_document_versions",
      {
        p_workspace_id: who.workspaceId,
        p_document_id: documentId,
        p_before_replaced_at: position.at,
        p_before_id: position.id,
        // One more than the page needs, to tell whether more follow.
        p_limit: previousLimit + 1,
      },
    );
    if (error) {
      logFailure("version list", who, {
        documentId,
        code: error.code,
        message: error.message,
      });
      return serviceServerError();
    }
    const rows = z.array(versionRowSchema).safeParse(data ?? []);
    if (!rows.success) {
      logFailure("version list", who, {
        documentId,
        issues: rows.error.issues,
      });
      return serviceServerError();
    }

    const hasMore = rows.data.length > previousLimit;
    const pageRows = rows.data.slice(0, previousLimit);
    for (const row of pageRows) {
      items.push({
        id: row.id,
        current: false,
        versionRef: null,
        title: row.title,
        fileType: row.file_type,
        sizeBytes: row.size_bytes,
        createdAt: toIsoTimestamp(row.became_current_at),
        replacedAt: toIsoTimestamp(row.replaced_at),
        state: row.state,
      });
    }

    const last = pageRows[pageRows.length - 1];
    const nextPosition = !hasMore
      ? null
      : last
        ? { at: last.replaced_at, id: last.id }
        : // limit 1 on the first page: only the current version fitted.
          AFTER_CURRENT_POSITION;
    return serviceOk({
      page: {
        items,
        nextCursor: nextPosition
          ? encodeServiceCursor(VERSION_LIST_CURSOR, documentId, nextPosition)
          : null,
      },
    });
  } catch (error) {
    logFailure("version list", who, { documentId, error });
    return serviceServerError();
  }
};

// ---------------------------------------------------------------------------
// getDocumentContent
// ---------------------------------------------------------------------------

type RenditionChoice =
  | {
      ok: true;
      rendition: ExtensionRendition;
      logicalBucket: LogicalBucket;
      path: string;
      extension: string;
    }
  | ServiceFailure;

const fileExtension = (document: DocumentWithRendition): string =>
  (
    document.file_type ||
    document.storage_path.split(".").pop() ||
    "bin"
  ).toLowerCase();

/**
 * The permitted rendition of the current version (plan v1): the converted
 * PDF for an Office file, never its original; the original for a PDF and for
 * every other type.
 */
const chooseRendition = (document: DocumentWithRendition): RenditionChoice => {
  const extension = fileExtension(document);
  if (!isCompletedConversionEligibleExtension(extension)) {
    return {
      ok: true,
      rendition: "original",
      logicalBucket: document.data_room_id
        ? DATA_ROOM_STORAGE_BUCKET_NAME
        : STORAGE_BUCKET_NAME,
      path: document.storage_path,
      extension,
    };
  }
  if (
    document.conversion_status !== "completed" ||
    !document.converted_storage_path
  ) {
    return document.conversion_status === "failed"
      ? serviceConflict(
          "This file could not be converted, so it has no file to read.",
          "RENDITION_UNAVAILABLE",
        )
      : serviceConflict(
          "This file is still being converted. Try again shortly.",
          "RENDITION_NOT_READY",
        );
  }
  return {
    ok: true,
    rendition: "converted",
    logicalBucket: document.data_room_id
      ? DATA_ROOM_CONVERTED_BUCKET_NAME
      : CONVERTED_STORAGE_BUCKET_NAME,
    path: document.converted_storage_path,
    extension: "pdf",
  };
};

/** Whether an active deletion claim covers the document. */
const isBeingDeleted = async (
  caller: ServiceCaller,
  documentId: string,
): Promise<ServiceResult<{ deleting: boolean }>> => {
  const supabase = createSupabaseServiceClient();
  const { data, error } = await supabase
    .from("document_deletion_claims")
    .select("claim_token")
    .eq("workspace_id", caller.workspaceId)
    .eq("status", "active")
    .contains("document_ids", [documentId])
    .limit(1);
  if (error) {
    logFailure("deletion claim check", caller, { documentId, error });
    return serviceServerError();
  }
  return serviceOk({ deleting: (data ?? []).length > 0 });
};

const beingDeleted = (): ServiceFailure<"GONE"> =>
  serviceFailure(410, "GONE", "This document is being deleted.");

/**
 * A short-lived URL to the current version's permitted rendition (see
 * `chooseRendition`), as an attachment named after the document. Needs doc
 * read; NOT_FOUND otherwise.
 *
 * Refused: a document under an active deletion claim (410 `GONE`); an Office
 * file without a finished conversion (409 `RENDITION_NOT_READY` or
 * `RENDITION_UNAVAILABLE`); a stored file that is missing (409
 * `CONTENT_UNAVAILABLE`); a workspace over its bandwidth (403
 * `BANDWIDTH_LIMIT_REACHED`, the public download routes' answer); a file that
 * was replaced while the URL was made (409 `VERSION_CHANGED`).
 *
 * Counted in the workspace's bandwidth as the public file route counts a
 * direct download: the limit is checked with the file's size before signing,
 * then the bytes and one storage read are recorded.
 */
export const getDocumentContent = async (
  caller: ServiceCaller,
  input: { documentId: string },
): Promise<ServiceResult<{ content: ExtensionDocumentContent }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const parsed = documentIdInputSchema.safeParse(input);
  if (!parsed.success) return serviceNotFound();
  const documentId = parsed.data.documentId;

  try {
    const found = await readableDocument(who, documentId);
    if (!found.ok) return found;
    const document = found.document;

    const claim = await isBeingDeleted(who, documentId);
    if (!claim.ok) return claim;
    if (claim.deleting) return beingDeleted();

    const choice = chooseRendition(document);
    if (!choice.ok) return choice;

    const head = await headObject({
      logicalBucket: choice.logicalBucket,
      path: choice.path,
    });
    if (!head.ok) {
      if (head.status === 404) {
        return serviceConflict(
          "The stored file for this document is not available.",
          "CONTENT_UNAVAILABLE",
        );
      }
      logFailure("content head", who, {
        documentId,
        status: head.status,
        message: head.message,
      });
      return serviceFailure(
        503,
        "SERVICE_UNAVAILABLE",
        "File storage is not available. Try again shortly.",
      );
    }
    const sizeBytes =
      typeof head.contentLength === "number" && head.contentLength >= 0
        ? head.contentLength
        : document.size_bytes;

    const bandwidth = await evaluateWorkspaceBandwidthLimit(
      who.workspaceId,
      sizeBytes,
    );
    if (bandwidth.shouldBlock) {
      return serviceFailure(
        403,
        "BANDWIDTH_LIMIT_REACHED",
        "This workspace has reached its bandwidth limit.",
      );
    }

    const fileName = sanitizeFileName(document.title, choice.extension);
    const contentType = getMimeType(choice.extension);
    const expiresAt = new Date(
      Date.now() + CONTENT_URL_TTL_SECONDS * 1000,
    ).toISOString();
    const url = await presignGetObject({
      logicalBucket: choice.logicalBucket,
      path: choice.path,
      expiresInSeconds: CONTENT_URL_TTL_SECONDS,
      responseContentDisposition: `attachment; filename="${fileName}"`,
      responseContentType: contentType,
    });

    // The URL must be for the current version: refuse if the file was
    // replaced, or a deletion began, while it was being made.
    const recheck = await readableDocument(who, documentId);
    if (!recheck.ok) return recheck;
    const stillCurrent =
      recheck.document.storage_path === document.storage_path &&
      (choice.rendition === "original" ||
        recheck.document.converted_storage_path === choice.path);
    if (!stillCurrent) {
      return serviceConflict(
        "The document's file changed while it was being read. Try again.",
        "VERSION_CHANGED",
      );
    }
    const claimAgain = await isBeingDeleted(who, documentId);
    if (!claimAgain.ok) return claimAgain;
    if (claimAgain.deleting) return beingDeleted();

    await trackWorkspaceBandwidth(who.workspaceId, sizeBytes, 0, {
      r2ClassBOps: 1,
    });

    return serviceOk({
      content: {
        url,
        expiresAt,
        versionRef: documentVersionRef(document),
        rendition: choice.rendition,
        fileName,
        contentType,
        sizeBytes,
      },
    });
  } catch (error) {
    logFailure("document content", who, { documentId, error });
    return serviceServerError();
  }
};
