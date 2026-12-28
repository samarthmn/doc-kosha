import "server-only";

import { createHash } from "node:crypto";
import type {
  ExtensionDocumentScope,
  ExtensionListScopeInput,
  ExtensionResolvedScope,
  ExtensionScopeDocument,
  ExtensionScopeDocumentReason,
  ServicePage,
} from "@dockosha/extension-api";
import { z } from "zod";

import { PDF_PROCESSING_MAX_INPUT_BYTES } from "@/lib/constants";
import {
  isCompletedConversionEligibleExtension,
  isImageExtension,
  isPdfExtension,
} from "@/lib/fileTypes";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  parseServiceCaller,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import { isVersionRef } from "@/modules/documents/server/versionRef";

// The files one piece of work covers: one document, chosen documents, a folder
// with everything below it, a data room, or the library.
//
// The list comes in pages ordered by document id, straight from the database.
// It needs no background job and has no limit on the number of files. Each
// page checks the caller's rights and leaves out files that are being deleted,
// in the same snapshot it reads the files from
// (20261227100200_scope_documents.sql). No file is opened: whether a file can
// be read is judged by the same rules as in permittedRendition.ts, from what
// the database knows about it.

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_CHOSEN_DOCUMENTS = 200;
const CURSOR_MAX_LENGTH = 512;

const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());

const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("document"), documentId: uuidSchema }).strict(),
  z
    .object({
      kind: z.literal("documents"),
      documentIds: z.array(uuidSchema).max(MAX_CHOSEN_DOCUMENTS),
    })
    .strict(),
  z.object({ kind: z.literal("folder"), folderId: uuidSchema }).strict(),
  z.object({ kind: z.literal("data_room"), dataRoomId: uuidSchema }).strict(),
  z.object({ kind: z.literal("library") }).strict(),
]) satisfies z.ZodType<ExtensionDocumentScope>;

const inputSchema = z
  .object({
    scope: scopeSchema,
    limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
    cursor: z.string().min(1).max(CURSOR_MAX_LENGTH).nullish(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

const cursorSchema = z
  .object({ v: z.literal(1), s: z.string(), id: uuidSchema })
  .strict();

/** Names the scope, so that a cursor cannot be used for another one. */
const scopeName = (
  workspaceId: string,
  scope: z.infer<typeof scopeSchema>,
): string => {
  const ids =
    scope.kind === "documents"
      ? [...new Set(scope.documentIds)].sort()
      : [scopeId(scope)];
  return createHash("sha256")
    .update(JSON.stringify([workspaceId, scope.kind, ids]), "utf8")
    .digest("hex")
    .slice(0, 32);
};

const encodeCursor = (scope: string, id: string): string =>
  Buffer.from(JSON.stringify({ v: 1, s: scope, id }), "utf8").toString(
    "base64url",
  );

const decodeCursor = (scope: string, cursor: string): string | null => {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    return parsed.success && parsed.data.s === scope ? parsed.data.id : null;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

/** The single id a scope is named by, if it has one. */
const scopeId = (scope: z.infer<typeof scopeSchema>): string | null => {
  switch (scope.kind) {
    case "document":
      return scope.documentId;
    case "folder":
      return scope.folderId;
    case "data_room":
      return scope.dataRoomId;
    default:
      return null;
  }
};

// Newer than the generated database types, so called through a narrow shape.
type ScopeListClient = {
  rpc: (
    fn: "service_list_scope_documents",
    args: {
      p_user_id: string;
      p_workspace_id: string;
      p_scope_kind: string;
      p_scope_id: string | null;
      p_document_ids: string[] | null;
      p_after_id: string | null;
      p_limit: number;
    },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

export type ScopeListDeps = { createClient?: () => ScopeListClient };

const rowSchema = z.object({
  documentId: z.string(),
  versionRef: z.string().refine(isVersionRef),
  title: z.string(),
  fileType: z.string(),
  sizeBytes: z.number().nonnegative(),
  dataRoomId: z.string().nullable(),
  folderId: z.string().nullable(),
  folderPath: z.array(z.string()),
  numPages: z.number().nullable(),
  /** The database names a stored file. */
  hasFile: z.boolean(),
  /** The conversion is finished and its PDF is stored. */
  hasConvertedFile: z.boolean(),
});

type ScopeRow = z.infer<typeof rowSchema>;

const answerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    dataRoomId: z.string().nullable(),
    name: z.string().nullable(),
    items: z.array(rowSchema),
    lastId: z.string().nullable(),
    more: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["INVALID_INPUT", "NOT_FOUND", "FORBIDDEN"]),
  }),
]);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Why no page of the file can be read; null when they can. */
const whyNotReadable = (
  row: ScopeRow,
  fileType: string,
): ExtensionScopeDocumentReason | null => {
  const isOwnFile = isPdfExtension(fileType) || isImageExtension(fileType);
  if (!isOwnFile && !isCompletedConversionEligibleExtension(fileType)) {
    return "type_not_read";
  }
  if (!row.hasFile) return "file_missing";
  if (!isOwnFile) {
    // The size of the converted PDF is not known here. Reading it refuses the
    // rare one that is over the limit.
    return row.hasConvertedFile ? null : "not_converted";
  }
  return row.sizeBytes > PDF_PROCESSING_MAX_INPUT_BYTES ? "too_large" : null;
};

const toScopeDocument = (row: ScopeRow): ExtensionScopeDocument => {
  const fileType = row.fileType.trim().toLowerCase().replace(/^\./u, "");
  const reason = whyNotReadable(row, fileType);
  const isPicture = isImageExtension(fileType);
  const pageCount = isPicture ? 1 : row.numPages;
  return {
    documentId: row.documentId,
    versionRef: row.versionRef,
    title: row.title,
    fileType,
    sizeBytes: row.sizeBytes,
    dataRoomId: row.dataRoomId,
    folderId: row.folderId,
    folderPath: row.folderPath,
    status: reason === null ? "readable" : "not_readable",
    reason,
    pageCount:
      reason === "type_not_read" || pageCount === null || pageCount < 1
        ? null
        : pageCount,
  };
};

/**
 * One page of the files of a scope that the caller's user may read now, with
 * the scope's room and name.
 *
 * A document, folder or room that is missing, elsewhere, or closed to the user
 * answers 404. Chosen documents like that are left out without a word. The
 * library without the right to read it answers 403. A page can hold fewer
 * files than `limit`; the list ends only when `nextCursor` is null.
 */
export const listScopeDocuments = async (
  caller: ServiceCaller,
  input: ExtensionListScopeInput,
  deps: ScopeListDeps = {},
): Promise<
  ServiceResult<{
    scope: ExtensionResolvedScope;
    page: ServicePage<ExtensionScopeDocument>;
  }>
> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const { workspaceId, userId } = parsedCaller.caller;

  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    return serviceInvalidInput(
      `Name a document, up to ${MAX_CHOSEN_DOCUMENTS} documents, a folder, a data room or the library, and a limit from 1 to ${MAX_LIMIT}.`,
    );
  }
  const { scope, limit, cursor } = parsed.data;
  const name = scopeName(workspaceId, scope);
  const after = cursor ? decodeCursor(name, cursor) : null;
  if (cursor && !after) {
    return serviceInvalidInput("The cursor is not valid for this list.");
  }

  try {
    const client = (
      deps.createClient ??
      (() => createSupabaseServiceClient() as unknown as ScopeListClient)
    )();
    const { data, error } = await client.rpc("service_list_scope_documents", {
      p_user_id: userId,
      p_workspace_id: workspaceId,
      p_scope_kind: scope.kind,
      p_scope_id: scopeId(scope),
      p_document_ids: scope.kind === "documents" ? scope.documentIds : null,
      p_after_id: after,
      p_limit: limit ?? DEFAULT_LIMIT,
    });
    const answer = error ? null : answerSchema.safeParse(data);
    if (!answer?.success) {
      console.error("[documents.scope] list failed", {
        workspaceId,
        kind: scope.kind,
        error: error ?? answer?.error.issues.slice(0, 3),
      });
      return serviceServerError("Failed to list the documents.");
    }
    if (!answer.data.ok) {
      switch (answer.data.code) {
        case "NOT_FOUND":
          return serviceNotFound();
        case "FORBIDDEN":
          return serviceForbidden(
            "You do not have access to this workspace's documents.",
          );
        case "INVALID_INPUT":
          return serviceInvalidInput();
      }
    }
    const { items, more, lastId, dataRoomId, name: scopeTitle } = answer.data;
    return serviceOk({
      scope: { dataRoomId, name: scopeTitle },
      page: {
        items: items.map(toScopeDocument),
        nextCursor: more && lastId ? encodeCursor(name, lastId) : null,
      },
    });
  } catch (error) {
    console.error("[documents.scope] list failed", {
      workspaceId,
      kind: scope.kind,
      error,
    });
    return serviceServerError("Failed to list the documents.");
  }
};
