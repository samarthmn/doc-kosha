import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { VERSION_REF_PATTERN } from "@/modules/documents/server/versionRef";
import {
  callerAuditActorJson,
  parseServiceCaller,
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
} from "@/server/serviceCaller";
import type { Json } from "@/types/generated/supabase";

// Server-side folder and document organizing for an explicit caller
// (Pre-AI, item 2).
//
// Each operation takes a `ServiceCaller` (the member whose rights apply and
// the audit actor), validates its input with Zod and calls one
// security-definer SQL function from
// supabase/migrations/20261222100200_folder_document_services.sql, or from
// 20261227100300_organize_document.sql for `organizeDocument`. That
// function checks the user's current rights with the item 1 helpers,
// validates again (same workspace; same room or both outside rooms; no folder
// moved into itself or below itself; sibling names as the app enforces them;
// the deletion-claim fence), writes, and sets the audit actor in the same
// transaction, so each audit entry names the caller's actor.
//
// A refusal is returned as `{ ok: false, status, code, message }` and leaves
// the row exactly as it was. These services never throw.
//
// The app's own routes (/api/folders/*, /api/documents/rename|move) and the
// browser's folder inserts keep their session paths unchanged; they do not
// call this module.

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** A folder as the services return it (same shape as `ExtensionFolder`). */
export type OrganizedFolder = {
  id: string;
  workspaceId: string;
  /** Null for a folder among the workspace's own documents. */
  dataRoomId: string | null;
  /** Null for a top-level folder. */
  parentFolderId: string | null;
  name: string;
  createdBy: string;
  createdAt: string;
};

/**
 * A document as the services return it. Storage paths are never returned.
 * `ExtensionDocument` adds `versionRef`, which the host builds from the
 * shared version-reference rule.
 */
export type OrganizedDocument = {
  id: string;
  workspaceId: string;
  dataRoomId: string | null;
  folderId: string | null;
  title: string;
  fileType: string;
  sizeBytes: number;
  numPages: number | null;
  conversionStatus: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type OrganizeErrorCode =
  | "INVALID_CALLER"
  | "INVALID_INPUT"
  | "INVALID_NAME"
  | "INVALID_MOVE"
  | "INVALID_DOCUMENT_TYPE"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "FOLDER_NAME_TAKEN"
  | "DOCUMENT_NAME_TAKEN"
  | "DOCUMENT_PROCESSING"
  | "DELETION_IN_PROGRESS"
  | "VERSION_CHANGED"
  | "NAME_CHANGED"
  | "FOLDER_CHANGED"
  | "TOO_MANY_FOLDERS"
  | "SERVER_ERROR";

const STATUS_BY_CODE: Record<OrganizeErrorCode, number> = {
  INVALID_CALLER: 400,
  INVALID_INPUT: 400,
  INVALID_NAME: 400,
  INVALID_MOVE: 400,
  INVALID_DOCUMENT_TYPE: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  FOLDER_NAME_TAKEN: 409,
  DOCUMENT_NAME_TAKEN: 409,
  DOCUMENT_PROCESSING: 409,
  DELETION_IN_PROGRESS: 409,
  VERSION_CHANGED: 409,
  NAME_CHANGED: 409,
  FOLDER_CHANGED: 409,
  TOO_MANY_FOLDERS: 400,
  SERVER_ERROR: 500,
};

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.keys(STATUS_BY_CODE));

const isKnownCode = (code: string): code is OrganizeErrorCode =>
  KNOWN_CODES.has(code);

export type FolderResult = ServiceResult<
  {
    folder: OrganizedFolder;
    /** False when the request asked for what was already there. */
    changed: boolean;
  },
  OrganizeErrorCode
>;

export type DocumentResult = ServiceResult<
  {
    document: OrganizedDocument;
    /** False when the request asked for what was already there. */
    changed: boolean;
  },
  OrganizeErrorCode
>;

export type OrganizeDocumentResult = ServiceResult<
  {
    document: OrganizedDocument;
    /** False when the document already had the new name and place. */
    changed: boolean;
    /** The folders this call made, from the top down. */
    createdFolders: OrganizedFolder[];
  },
  OrganizeErrorCode
>;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const uuidSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

const nullableUuidSchema = uuidSchema
  .nullish()
  .transform((value) => value ?? null);

/** Same rule as /api/folders/rename. */
const FOLDER_NAME_MAX_LENGTH = 120;

const folderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(FOLDER_NAME_MAX_LENGTH)
  .refine(
    (value) =>
      !value.includes("\0") && !value.includes("/") && !value.includes("\\"),
    { message: "Invalid folder name" },
  );

/**
 * Same rule as /api/documents/rename (`SafeBaseNameSchema`). The file type's
 * extension is kept: a trailing `.<ext>` is dropped and added back once.
 */
const DOCUMENT_NAME_MAX_LENGTH = 200;

const documentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(DOCUMENT_NAME_MAX_LENGTH)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.includes("..") &&
      !value.includes("/") &&
      !value.includes("\\"),
    { message: "Invalid name" },
  );

const createFolderInputSchema = z
  .object({
    /** Null (or omitted) for the workspace's documents outside rooms. */
    dataRoomId: nullableUuidSchema,
    /** Null (or omitted) for the top level. */
    parentFolderId: nullableUuidSchema,
    name: folderNameSchema,
  })
  .strict();

const renameFolderInputSchema = z
  .object({ folderId: uuidSchema, name: folderNameSchema })
  .strict();

const moveFolderInputSchema = z
  .object({
    folderId: uuidSchema,
    /** Null for the top level of the folder's room or of workspace documents. */
    parentFolderId: nullableUuidSchema,
  })
  .strict();

const renameDocumentInputSchema = z
  .object({ documentId: uuidSchema, title: documentNameSchema })
  .strict();

const moveDocumentInputSchema = z
  .object({
    documentId: uuidSchema,
    /** Null for the top level of the document's room or of workspace documents. */
    folderId: nullableUuidSchema,
  })
  .strict();

/** Same limit as create_data_room_with_tree. */
const FOLDER_PATH_MAX_LEVELS = 10;

const organizeDocumentInputSchema = z
  .object({
    documentId: uuidSchema,
    versionRef: z.string().regex(VERSION_REF_PATTERN),
    /** Compared exactly as it was shown, so it is never trimmed. */
    expectedTitle: z.string(),
    expectedFolderId: uuidSchema.nullable(),
    title: documentNameSchema.optional(),
    folder: z
      .object({
        folderId: uuidSchema.nullable().optional(),
        newPath: z
          .array(folderNameSchema)
          .min(1)
          .max(FOLDER_PATH_MAX_LEVELS)
          .readonly()
          .optional(),
      })
      .strict()
      .refine(
        (value) =>
          (value.folderId === undefined) !== (value.newPath === undefined),
        { message: "Expected a folderId or a newPath" },
      )
      .optional(),
  })
  .strict()
  .refine((value) => value.title !== undefined || value.folder !== undefined, {
    message: "Expected a title or a folder",
  });

export type CreateFolderInput = z.input<typeof createFolderInputSchema>;
export type RenameFolderInput = z.input<typeof renameFolderInputSchema>;
export type MoveFolderInput = z.input<typeof moveFolderInputSchema>;
export type RenameDocumentInput = z.input<typeof renameDocumentInputSchema>;
export type MoveDocumentInput = z.input<typeof moveDocumentInputSchema>;
export type OrganizeDocumentInput = z.input<typeof organizeDocumentInputSchema>;

const INVALID_NAME_MESSAGES = {
  folder: `A folder name must be 1 to ${FOLDER_NAME_MAX_LENGTH} characters, without "/" or "\\".`,
  document: `A name must be 1 to ${DOCUMENT_NAME_MAX_LENGTH} characters, without "..", "/" or "\\".`,
} as const;

/** Parses input; a bad name is INVALID_NAME, anything else INVALID_INPUT. */
const parseInput = <Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  nameField: "name" | "title",
  nameKind: keyof typeof INVALID_NAME_MESSAGES,
):
  | { ok: true; value: z.output<Schema> }
  | { ok: false; failure: ServiceFailure<OrganizeErrorCode> } => {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, value: parsed.data };
  const nameIssue = parsed.error.issues.some(
    (issue) => issue.path[0] === nameField,
  );
  return {
    ok: false,
    failure: nameIssue
      ? serviceFailure(400, "INVALID_NAME", INVALID_NAME_MESSAGES[nameKind])
      : serviceInvalidInput(),
  };
};

// ---------------------------------------------------------------------------
// Database calls
// ---------------------------------------------------------------------------

type OrganizeFunctions = {
  create_folder_for_caller: {
    Args: {
      p_user_id: string;
      p_actor: Json;
      p_workspace_id: string;
      p_data_room_id: string | null;
      p_parent_folder_id: string | null;
      p_name: string;
    };
    Returns: Json;
  };
  rename_folder_for_caller: {
    Args: {
      p_user_id: string;
      p_actor: Json;
      p_workspace_id: string;
      p_folder_id: string;
      p_name: string;
    };
    Returns: Json;
  };
  move_folder_for_caller: {
    Args: {
      p_user_id: string;
      p_actor: Json;
      p_workspace_id: string;
      p_folder_id: string;
      p_parent_folder_id: string | null;
    };
    Returns: Json;
  };
  rename_document_for_caller: {
    Args: {
      p_user_id: string;
      p_actor: Json;
      p_workspace_id: string;
      p_document_id: string;
      p_name: string;
    };
    Returns: Json;
  };
  move_document_for_caller: {
    Args: {
      p_user_id: string;
      p_actor: Json;
      p_workspace_id: string;
      p_document_id: string;
      p_folder_id: string | null;
    };
    Returns: Json;
  };
  organize_document_for_caller: {
    Args: {
      p_user_id: string;
      p_actor: Json;
      p_workspace_id: string;
      p_document_id: string;
      p_version_ref: string;
      p_expected_title: string;
      p_expected_folder_id: string | null;
      p_title: string | null;
      p_change_folder: boolean;
      p_folder_id: string | null;
      p_new_path: string[] | null;
    };
    Returns: Json;
  };
};

/**
 * The functions from `20261222100200_folder_document_services.sql` and
 * `20261227100300_organize_document.sql`. The
 * generated database types are regenerated once at integration, so this
 * module calls them through this narrow local schema and validates answers.
 */
type OrganizeDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: OrganizeFunctions;
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const organizeClient = (): SupabaseClient<OrganizeDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<OrganizeDatabase>;

const folderRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  data_room_id: z.string().nullable(),
  parent_folder_id: z.string().nullable(),
  name: z.string(),
  created_by: z.string(),
  created_at: z.string(),
});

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
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type OrganizedDocumentRow = z.infer<typeof documentRowSchema>;

const refusalSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
});

const folderAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    changed: z.boolean(),
    folder: folderRowSchema,
  }),
  refusalSchema,
]);

const documentAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    changed: z.boolean(),
    document: documentRowSchema,
  }),
  refusalSchema,
]);

const organizeAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    changed: z.boolean(),
    document: documentRowSchema,
    created_folders: z.array(folderRowSchema),
  }),
  refusalSchema,
]);

const toFolder = (row: z.infer<typeof folderRowSchema>): OrganizedFolder => ({
  id: row.id,
  workspaceId: row.workspace_id,
  dataRoomId: row.data_room_id,
  parentFolderId: row.parent_folder_id,
  name: row.name,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

/** Maps a `documents` row (as the SQL functions return it). */
export const toOrganizedDocument = (
  row: OrganizedDocumentRow,
): OrganizedDocument => ({
  id: row.id,
  workspaceId: row.workspace_id,
  dataRoomId: row.data_room_id,
  folderId: row.folder_id,
  title: row.title,
  fileType: row.file_type,
  sizeBytes: row.size_bytes,
  numPages: row.num_pages,
  conversionStatus: row.conversion_status,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** The JSON a SQL function returns for a document row. */
export const organizedDocumentRowSchema = documentRowSchema;

const refusal = (code: string, message: string) => {
  const known = isKnownCode(code) ? code : "SERVER_ERROR";
  return serviceFailure(
    STATUS_BY_CODE[known],
    known,
    known === "SERVER_ERROR" ? "Server error" : message,
  );
};

const callFunction = async <Name extends keyof OrganizeFunctions>(
  name: Name,
  args: OrganizeFunctions[Name]["Args"],
  context: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false }> => {
  try {
    const { data, error } = await organizeClient().rpc(name, args);
    if (error) {
      console.error(`[documents/organize] ${name} failed`, {
        ...context,
        code: error.code,
        message: error.message,
      });
      return { ok: false };
    }
    return { ok: true, data };
  } catch (error) {
    console.error(`[documents/organize] ${name} failed`, { ...context, error });
    return { ok: false };
  }
};

const folderCall = async <Name extends keyof OrganizeFunctions>(
  name: Name,
  args: OrganizeFunctions[Name]["Args"],
  context: Record<string, unknown>,
): Promise<FolderResult> => {
  const answer = await callFunction(name, args, context);
  if (!answer.ok) return serviceServerError();
  const parsed = folderAnswerSchema.safeParse(answer.data);
  if (!parsed.success) {
    console.error(`[documents/organize] ${name}: unexpected answer`, {
      ...context,
      issues: parsed.error.issues,
    });
    return serviceServerError();
  }
  if (!parsed.data.ok) return refusal(parsed.data.code, parsed.data.message);
  return serviceOk({
    folder: toFolder(parsed.data.folder),
    changed: parsed.data.changed,
  });
};

const documentCall = async <Name extends keyof OrganizeFunctions>(
  name: Name,
  args: OrganizeFunctions[Name]["Args"],
  context: Record<string, unknown>,
): Promise<DocumentResult> => {
  const answer = await callFunction(name, args, context);
  if (!answer.ok) return serviceServerError();
  const parsed = documentAnswerSchema.safeParse(answer.data);
  if (!parsed.success) {
    console.error(`[documents/organize] ${name}: unexpected answer`, {
      ...context,
      issues: parsed.error.issues,
    });
    return serviceServerError();
  }
  if (!parsed.data.ok) return refusal(parsed.data.code, parsed.data.message);
  return serviceOk({
    document: toOrganizedDocument(parsed.data.document),
    changed: parsed.data.changed,
  });
};

/** The validated caller and its SQL arguments, or a 400 INVALID_CALLER. */
const callerArgs = (
  value: unknown,
):
  | {
      ok: true;
      caller: ServiceCaller;
      args: { p_user_id: string; p_actor: Json; p_workspace_id: string };
    }
  | { ok: false; failure: ServiceFailure<"INVALID_CALLER"> } => {
  const parsed = parseServiceCaller(value);
  if (!parsed.ok) return { ok: false, failure: parsed };
  const caller = parsed.caller;
  return {
    ok: true,
    caller,
    args: {
      p_user_id: caller.userId,
      p_actor: callerAuditActorJson(caller),
      p_workspace_id: caller.workspaceId,
    },
  };
};

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

/**
 * Creates a folder in a room (`dataRoomId`) or among the workspace's own
 * documents (`dataRoomId` null), at the top level or inside `parentFolderId`
 * of the same place. Needs the caller's edit right there. `createdBy` is the
 * caller's user; the audit log names the caller's actor.
 */
export const createFolder = async (
  caller: ServiceCaller,
  input: CreateFolderInput,
): Promise<FolderResult> => {
  const who = callerArgs(caller);
  if (!who.ok) return who.failure;
  const parsed = parseInput(createFolderInputSchema, input, "name", "folder");
  if (!parsed.ok) return parsed.failure;
  const { dataRoomId, parentFolderId, name } = parsed.value;
  return folderCall(
    "create_folder_for_caller",
    {
      ...who.args,
      p_data_room_id: dataRoomId,
      p_parent_folder_id: parentFolderId,
      p_name: name,
    },
    { workspaceId: who.caller.workspaceId, dataRoomId },
  );
};

/** Renames a folder. Siblings may not share a name (ignoring case). */
export const renameFolder = async (
  caller: ServiceCaller,
  input: RenameFolderInput,
): Promise<FolderResult> => {
  const who = callerArgs(caller);
  if (!who.ok) return who.failure;
  const parsed = parseInput(renameFolderInputSchema, input, "name", "folder");
  if (!parsed.ok) return parsed.failure;
  const { folderId, name } = parsed.value;
  return folderCall(
    "rename_folder_for_caller",
    { ...who.args, p_folder_id: folderId, p_name: name },
    { workspaceId: who.caller.workspaceId, folderId },
  );
};

/**
 * Moves a folder under `parentFolderId` (null: the top level) in the same
 * room, or within the workspace's documents. Never into itself or below
 * itself, never next to a folder of the same name. A destination in another
 * room or workspace answers NOT_FOUND.
 */
export const moveFolder = async (
  caller: ServiceCaller,
  input: MoveFolderInput,
): Promise<FolderResult> => {
  const who = callerArgs(caller);
  if (!who.ok) return who.failure;
  const parsed = parseInput(moveFolderInputSchema, input, "name", "folder");
  if (!parsed.ok) return parsed.failure;
  const { folderId, parentFolderId } = parsed.value;
  return folderCall(
    "move_folder_for_caller",
    { ...who.args, p_folder_id: folderId, p_parent_folder_id: parentFolderId },
    { workspaceId: who.caller.workspaceId, folderId },
  );
};

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/**
 * Renames a document. `title` is the new base name; the document's extension
 * is kept (a trailing `.<ext>` in `title` is not doubled). Refused while the
 * document is still processing, or when a sibling has the same title.
 */
export const renameDocument = async (
  caller: ServiceCaller,
  input: RenameDocumentInput,
): Promise<DocumentResult> => {
  const who = callerArgs(caller);
  if (!who.ok) return who.failure;
  const parsed = parseInput(
    renameDocumentInputSchema,
    input,
    "title",
    "document",
  );
  if (!parsed.ok) return parsed.failure;
  const { documentId, title } = parsed.value;
  return documentCall(
    "rename_document_for_caller",
    { ...who.args, p_document_id: documentId, p_name: title },
    { workspaceId: who.caller.workspaceId, documentId },
  );
};

/**
 * Moves a document into `folderId` (null: the top level) in the same room,
 * or within the workspace's documents. Refused while the document is still
 * processing, or when the destination has a file with the same title. A
 * destination in another room or workspace answers NOT_FOUND.
 */
export const moveDocument = async (
  caller: ServiceCaller,
  input: MoveDocumentInput,
): Promise<DocumentResult> => {
  const who = callerArgs(caller);
  if (!who.ok) return who.failure;
  const parsed = parseInput(
    moveDocumentInputSchema,
    input,
    "title",
    "document",
  );
  if (!parsed.ok) return parsed.failure;
  const { documentId, folderId } = parsed.value;
  return documentCall(
    "move_document_for_caller",
    { ...who.args, p_document_id: documentId, p_folder_id: folderId },
    { workspaceId: who.caller.workspaceId, documentId },
  );
};

/** Why the input is refused: a name, the length of the path, or its shape. */
const organizeInputFailure = (
  error: z.ZodError,
): ServiceFailure<OrganizeErrorCode> => {
  const { issues } = error;
  if (issues.some((issue) => issue.path[0] === "title")) {
    return serviceFailure(400, "INVALID_NAME", INVALID_NAME_MESSAGES.document);
  }
  const inPath = issues.filter(
    (issue) => issue.path[0] === "folder" && issue.path[1] === "newPath",
  );
  if (inPath.some((issue) => issue.path.length > 2)) {
    return serviceFailure(400, "INVALID_NAME", INVALID_NAME_MESSAGES.folder);
  }
  return inPath.length > 0
    ? serviceInvalidInput(
        `A folder path has 1 to ${FOLDER_PATH_MAX_LEVELS} levels.`,
      )
    : serviceInvalidInput();
};

/**
 * Applies one reviewed line: a new name, a new place, or both in one step.
 * `versionRef`, `expectedTitle` and `expectedFolderId` are what the person
 * saw; when one of them no longer fits, the line is refused
 * (`VERSION_CHANGED`, `NAME_CHANGED`, `FOLDER_CHANGED`) and nothing changes.
 *
 * `title` follows the rules of `renameDocument`. `folder.folderId` is an
 * existing folder of the same place (null: the top level). `folder.newPath`
 * names folders from the top level down; existing ones are used and only the
 * missing ones are made, in the same step as the change.
 *
 * Safe to repeat: a document that already has the new name and place answers
 * `changed: false` before the expected values are compared.
 */
export const organizeDocument = async (
  caller: ServiceCaller,
  input: OrganizeDocumentInput,
): Promise<OrganizeDocumentResult> => {
  const who = callerArgs(caller);
  if (!who.ok) return who.failure;
  const parsed = organizeDocumentInputSchema.safeParse(input);
  if (!parsed.success) return organizeInputFailure(parsed.error);
  const { documentId, versionRef, expectedTitle, expectedFolderId } =
    parsed.data;
  const { title, folder } = parsed.data;

  const context = { workspaceId: who.caller.workspaceId, documentId };
  const answer = await callFunction(
    "organize_document_for_caller",
    {
      ...who.args,
      p_document_id: documentId,
      p_version_ref: versionRef,
      p_expected_title: expectedTitle,
      p_expected_folder_id: expectedFolderId,
      p_title: title ?? null,
      p_change_folder: folder !== undefined,
      p_folder_id: folder?.folderId ?? null,
      p_new_path: folder?.newPath ? [...folder.newPath] : null,
    },
    context,
  );
  if (!answer.ok) return serviceServerError();
  const result = organizeAnswerSchema.safeParse(answer.data);
  if (!result.success) {
    console.error(
      "[documents/organize] organize_document_for_caller: unexpected answer",
      { ...context, issues: result.error.issues },
    );
    return serviceServerError();
  }
  if (!result.data.ok) return refusal(result.data.code, result.data.message);
  return serviceOk({
    document: toOrganizedDocument(result.data.document),
    changed: result.data.changed,
    createdFolders: result.data.created_folders.map(toFolder),
  });
};
