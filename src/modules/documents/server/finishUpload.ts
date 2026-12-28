import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { isSupportedUploadExtension } from "@/lib/constants";
import { usesServerUploadFinish } from "@/lib/featureSwitches";
import { isActiveConvertibleExtension, isPdfExtension } from "@/lib/fileTypes";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { assertDocumentUploadAllowed } from "@/modules/billing/server/planGuards";
import { replaceWithVersioning } from "@/modules/document-versioning";
import {
  REDACTION_SOURCE_CHANGED,
  REDACTION_SOURCE_REQUIRED,
} from "@/modules/documents/redactionSource";
import { ensurePdfFileName } from "@/modules/documents/redactionNaming";
import { storedSourcePathSchema } from "@/modules/document-versioning/server/schemas";
import { recordDocumentFileChange } from "@/modules/documents/server/documentLifecycle";
import {
  isDocumentVersioningError,
  VersioningPreMutationConflictError,
} from "@/modules/document-versioning/server/errors";
import { runExtensionHook } from "@/extensions/server";
import { findSiblingTitleConflict } from "@/server/documentMetadataMutation";
import { admitDocumentProcessingJob } from "@/server/documentProcessingQueue";
import { resolveMultipartAccessWithRetry } from "@/server/storage/multipartAccess";
import {
  callerAuditActor,
  callerAuditActorDisplay,
  callerAuditActorJson,
  callerHasPermission,
  parseServiceCaller,
  serviceFailure,
  serviceOk,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  checkCallerEditRight,
  checkStoredUpload,
  deleteRefusedUpload,
  fileExtensionOf,
  parseDocumentUploadPath,
  verifyDocumentUploadIntent,
  type DocumentUploadIntent,
  type UploadDestination,
} from "@/server/uploadVerification";
import {
  claimUploadCompletion,
  completeUploadCompletion,
  findDocumentByStoragePath,
  isStoragePathReferenced,
  releaseUploadCompletion,
} from "./uploadCompletions";
import type { Json } from "@/types/generated/supabase";

// Server-finished uploads (Sprint 3, task 12).
//
// After the browser has put the bytes in storage (multipart, the single
// presigned upload, or a file inside a folder upload), it asks the server to
// finish. The server checks the session, the signed upload intent, the edit
// right, the destination folder or room, the stored object (exists, size from
// storage metadata), the real file type from the first bytes and the plan
// limits. Then it records the document with the user's session (RLS applies,
// and the audit trigger takes the actor from that session), starts the
// conversion through the existing queue, and runs the `document.uploadFinished`
// hook. Completion is keyed by storage path: a repeat returns the same
// document. A refused upload's object is deleted.
//
// With `UPLOAD_FINISH_MODE=client` the server answers 409
// `UPLOAD_FINISH_CLIENT_MODE` before reading anything, and the browser runs
// its previous path unchanged.
//
// Pre-AI, item 2: `finishDocumentUpload` takes an optional `ServiceCaller`
// (an API key or a delegated grant acting for a member; see
// src/server/serviceCaller.ts). Without it, the session path above runs
// unchanged. With it there is no session: the intent must have been signed
// for that caller (`startDocumentUpload`), every check runs for the caller's
// user through the service role (the item 1 rights helpers), and the
// document is recorded by `insert_uploaded_document_for_caller`
// (20261222100200_folder_document_services.sql), which checks the right and
// the destination again, refuses a second document with the same title in
// the folder, and sets the caller's audit actor in the same transaction.
// Completion stays keyed by storage path, so a repeat returns the same
// document. The caller path has no browser fallback, so it does not depend
// on `UPLOAD_FINISH_MODE`; it never replaces a document and never records a
// redacted copy.

const UPLOAD_FINISH_CLIENT_MODE_CODE = "UPLOAD_FINISH_CLIENT_MODE";

const finishUploadRequestSchema = z.object({
  workspaceId: z.string().uuid(),
  storagePath: z.string().trim().min(1).max(2048),
  intentToken: z.string().min(1).max(8192),
  /**
   * `redaction`: a redacted PDF the redaction studio produced. It is saved
   * as already processed (as before), with the page count the redaction
   * reported.
   */
  purpose: z.enum(["upload", "redaction"]).optional().default("upload"),
  numPages: z.number().int().positive().max(100_000).nullable().optional(),
  /**
   * The document's file that was redacted. Required for `redaction`: the
   * result, over its document or as a copy, is saved only while that file is
   * still current.
   */
  expectedStoragePath: storedSourcePathSchema.optional(),
});

type FinishUploadRequest = z.infer<typeof finishUploadRequestSchema>;

type FinishUploadResponse = {
  status: number;
  body: Record<string, unknown>;
};

type FinishUploadDependencies = {
  /** Runs work after the response is sent (Next's `after`). */
  runAfterResponse: (task: () => Promise<void>) => void;
};

type FinishedDocument = {
  id: string;
  folderId: string | null;
  dataRoomId: string | null;
  conversionStatus: string;
};

const failure = (
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
): FinishUploadResponse => ({
  status,
  body: { error, code, ...extra },
});

const retryable = (status: number, code: string, error: string) =>
  failure(status, code, error, { retryable: true });

const success = (params: {
  document: FinishedDocument;
  replaced: boolean;
  repeated: boolean;
  conversionStarted: boolean;
}): FinishUploadResponse => ({
  status: 200,
  body: { ok: true, ...params },
});

const DOCUMENT_SELECT = "id, folder_id, data_room_id, conversion_status";

type DocumentRow = {
  id: string;
  folder_id: string | null;
  data_room_id: string | null;
  conversion_status: string;
};

const toFinishedDocument = (row: DocumentRow): FinishedDocument => ({
  id: row.id,
  folderId: row.folder_id,
  dataRoomId: row.data_room_id,
  conversionStatus: row.conversion_status,
});

type UserClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;

/** Who finishes the upload: the signed-in session, or an explicit caller. */
type FinishAccess =
  | { kind: "session"; supabase: UserClient; userId: string }
  | { kind: "caller"; caller: ServiceCaller; userId: string };

/**
 * The document a completed key points at, for a caller: read through the
 * service role in the caller's workspace, and only while the caller's user
 * may still read its room or the workspace's documents.
 */
const readFinishedDocumentForCaller = async (
  caller: ServiceCaller,
  documentId: string,
): Promise<FinishedDocument | "forbidden" | null> => {
  const { data } = await createSupabaseServiceClient()
    .from("documents")
    .select(DOCUMENT_SELECT)
    .eq("id", documentId)
    .eq("workspace_id", caller.workspaceId)
    .maybeSingle();
  if (!data) return null;
  const canRead = await callerHasPermission(
    caller,
    data.data_room_id
      ? { kind: "data_room.read", roomId: data.data_room_id }
      : { kind: "workspace_documents.read" },
  );
  return canRead ? toFinishedDocument(data) : "forbidden";
};

/** The document a completed key points at, read with the user's session. */
const readFinishedDocument = async (
  supabase: UserClient,
  documentId: string,
): Promise<FinishedDocument | null> => {
  const { data } = await supabase
    .from("documents")
    .select(DOCUMENT_SELECT)
    .eq("id", documentId)
    .maybeSingle();
  return data ? toFinishedDocument(data) : null;
};

const repeatResponse = async (
  access: FinishAccess,
  documentId: string | null,
  replaced: boolean,
): Promise<FinishUploadResponse> => {
  const document = !documentId
    ? null
    : access.kind === "session"
      ? await readFinishedDocument(access.supabase, documentId)
      : await readFinishedDocumentForCaller(access.caller, documentId);
  if (document === "forbidden") {
    return failure(403, "FORBIDDEN", "Forbidden: Insufficient permissions");
  }
  if (!document) {
    return failure(
      410,
      "UPLOAD_DOCUMENT_GONE",
      "This upload was already finished, but its document no longer exists.",
    );
  }
  return success({
    document,
    replaced,
    repeated: true,
    conversionStarted: false,
  });
};

const checkEditRight = async (
  supabase: UserClient,
  workspaceId: string,
  dataRoomId: string | null,
) =>
  resolveMultipartAccessWithRetry(async () =>
    dataRoomId
      ? await supabase.rpc("can_edit_data_room", {
          ws: workspaceId,
          room_id: dataRoomId,
        })
      : await supabase.rpc("can_edit_workspace_documents", { ws: workspaceId }),
  );

type DestinationCheck =
  | { ok: true }
  | { ok: false; unavailable: true }
  | { ok: false; unavailable: false; response: FinishUploadResponse };

const checkDestination = async (
  supabase: UserClient,
  workspaceId: string,
  destination: UploadDestination,
): Promise<DestinationCheck> => {
  if (destination.dataRoomId) {
    const { data: room, error } = await supabase
      .from("data_rooms")
      .select("id, workspace_id")
      .eq("id", destination.dataRoomId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (error) return { ok: false, unavailable: true };
    if (!room) {
      return {
        ok: false,
        unavailable: false,
        response: failure(
          404,
          "UPLOAD_DESTINATION_NOT_FOUND",
          "Data room not found or does not belong to workspace",
        ),
      };
    }
  }

  if (destination.folderId) {
    const { data: folder, error } = await supabase
      .from("folders")
      .select("id, workspace_id, data_room_id")
      .eq("id", destination.folderId)
      .maybeSingle();
    if (error) return { ok: false, unavailable: true };
    if (
      !folder ||
      folder.workspace_id !== workspaceId ||
      (folder.data_room_id ?? null) !== destination.dataRoomId
    ) {
      return {
        ok: false,
        unavailable: false,
        response: failure(
          404,
          "UPLOAD_DESTINATION_NOT_FOUND",
          "The destination folder no longer exists in this workspace",
        ),
      };
    }
  }

  return { ok: true };
};

/** `checkDestination` for a caller: the same checks through the service role. */
const checkCallerDestination = async (
  caller: ServiceCaller,
  destination: UploadDestination,
): Promise<DestinationCheck> => {
  const supabase = createSupabaseServiceClient();
  if (destination.dataRoomId) {
    const { data: room, error } = await supabase
      .from("data_rooms")
      .select("id, workspace_id")
      .eq("id", destination.dataRoomId)
      .eq("workspace_id", caller.workspaceId)
      .maybeSingle();
    if (error) return { ok: false, unavailable: true };
    if (!room) {
      return {
        ok: false,
        unavailable: false,
        response: failure(
          404,
          "UPLOAD_DESTINATION_NOT_FOUND",
          "Data room not found or does not belong to workspace",
        ),
      };
    }
  }

  if (destination.folderId) {
    const { data: folder, error } = await supabase
      .from("folders")
      .select("id, workspace_id, data_room_id")
      .eq("id", destination.folderId)
      .eq("workspace_id", caller.workspaceId)
      .maybeSingle();
    if (error) return { ok: false, unavailable: true };
    if (!folder || (folder.data_room_id ?? null) !== destination.dataRoomId) {
      return {
        ok: false,
        unavailable: false,
        response: failure(
          404,
          "UPLOAD_DESTINATION_NOT_FOUND",
          "The destination folder no longer exists in this workspace",
        ),
      };
    }
  }

  return { ok: true };
};

const STORED_CHECK_FAILURES: Record<
  "missing" | "empty" | "size_mismatch" | "type_mismatch",
  { status: number; code: string; message: (extension: string) => string }
> = {
  missing: {
    status: 404,
    code: "UPLOAD_OBJECT_MISSING",
    message: () =>
      "The uploaded file was not found in storage. Upload it again.",
  },
  empty: {
    status: 400,
    code: "UPLOAD_SIZE_MISMATCH",
    message: () => "The uploaded file is empty.",
  },
  size_mismatch: {
    status: 400,
    code: "UPLOAD_SIZE_MISMATCH",
    message: () => "Uploaded object size does not match expected size",
  },
  type_mismatch: {
    status: 422,
    code: "UPLOAD_TYPE_MISMATCH",
    message: (extension) =>
      `The file's contents do not match its type (.${extension}). Check the file and upload it again.`,
  },
};

/**
 * Finishes one uploaded document. Never throws for an expected failure; an
 * unexpected error is caught by the route.
 *
 * `caller` (optional): finish for an explicit caller instead of the session
 * (see the note at the top of this file). The body's `workspaceId` must be
 * the caller's, and `purpose` must be `upload`.
 */
export const finishDocumentUpload = async (
  rawBody: unknown,
  deps: FinishUploadDependencies,
  caller?: ServiceCaller,
): Promise<FinishUploadResponse> => {
  let explicitCaller: ServiceCaller | null = null;
  if (caller !== undefined) {
    const parsedCaller = parseServiceCaller(caller);
    if (!parsedCaller.ok) {
      return failure(400, "INVALID_CALLER", "The caller is not valid.");
    }
    explicitCaller = parsedCaller.caller;
  } else if (!usesServerUploadFinish()) {
    return failure(
      409,
      UPLOAD_FINISH_CLIENT_MODE_CODE,
      "Server-side upload finishing is switched off",
    );
  }

  const parsed = finishUploadRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return failure(400, "INVALID_REQUEST", "Invalid request");
  }
  const request = parsed.data;
  const { storagePath } = request;

  let access: FinishAccess;
  if (explicitCaller) {
    if (
      request.workspaceId.toLowerCase() !== explicitCaller.workspaceId ||
      request.purpose !== "upload"
    ) {
      return failure(400, "INVALID_REQUEST", "Invalid request");
    }
    // The caller's own (lower-cased) id, as the intent and the path carry it.
    request.workspaceId = explicitCaller.workspaceId;
    access = {
      kind: "caller",
      caller: explicitCaller,
      userId: explicitCaller.userId,
    };
  } else {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();
    if (userError || !user) {
      return failure(401, "UNAUTHORIZED", "Unauthorized");
    }
    access = { kind: "session", supabase, userId: user.id };
  }
  const { workspaceId } = request;
  const userId = access.userId;

  // The intent proves the server handed this storage path to this user for
  // this file. Nothing is deleted before it is verified.
  const intentCheck = verifyDocumentUploadIntent({
    intentToken: request.intentToken,
    userId,
    workspaceId,
    storagePath,
    ...(explicitCaller ? { caller: explicitCaller } : {}),
  });
  if (!intentCheck.ok) {
    return failure(intentCheck.status, intentCheck.code, intentCheck.message);
  }
  const intent = intentCheck.intent;

  const destination = parseDocumentUploadPath(storagePath, workspaceId);
  if (
    !destination ||
    destination.logicalBucket !== intent.logicalBucket ||
    (intent.assetKind === "data-room-document") !==
      (destination.dataRoomId !== null)
  ) {
    return failure(
      400,
      "UPLOAD_INTENT_MISMATCH",
      "Upload intent does not match this upload",
    );
  }

  const replacing = intent.replaceDocumentId !== null;
  let claim: Awaited<ReturnType<typeof claimUploadCompletion>>;
  try {
    claim = await claimUploadCompletion({
      storagePath,
      workspaceId,
      userId,
      kind: replacing ? "replace" : "insert",
    });
  } catch (error) {
    console.error("[finish-upload] failed to claim completion key", {
      workspaceId,
      error,
    });
    return retryable(
      503,
      "UPLOAD_FINISH_UNAVAILABLE",
      "Unable to finish the upload right now. Try again.",
    );
  }
  if (claim.kind === "completed") {
    return repeatResponse(access, claim.documentId, replacing);
  }
  if (claim.kind === "busy") {
    return retryable(
      409,
      "UPLOAD_FINISH_IN_PROGRESS",
      "This upload is still being finished. Try again in a moment.",
    );
  }

  const claimToken = claim.claimToken;
  try {
    return await finishClaimedUpload({
      access,
      request,
      intent,
      destination,
      claimToken,
      deps,
    });
  } catch (error) {
    // Give the key back; the object stays so a retry can finish it. A
    // document recorded before the error is found through its storage path.
    console.error("[finish-upload] unexpected error", { workspaceId, error });
    await releaseUploadCompletion({ storagePath, claimToken }).catch(
      () => undefined,
    );
    return retryable(
      500,
      "UPLOAD_FINISH_FAILED",
      "Failed to finish the upload. Try again.",
    );
  }
};

const finishClaimedUpload = async (params: {
  access: FinishAccess;
  request: FinishUploadRequest;
  intent: DocumentUploadIntent;
  destination: UploadDestination;
  claimToken: string;
  deps: FinishUploadDependencies;
}): Promise<FinishUploadResponse> => {
  const { access, request, intent, destination, claimToken, deps } = params;
  const userId = access.userId;
  const { workspaceId, storagePath } = request;
  const replacing = intent.replaceDocumentId !== null;

  const release = async () => {
    try {
      await releaseUploadCompletion({ storagePath, claimToken });
    } catch (error) {
      console.error("[finish-upload] failed to release completion key", {
        workspaceId,
        error,
      });
    }
  };

  const complete = async (documentId: string) => {
    try {
      await completeUploadCompletion({ storagePath, claimToken, documentId });
    } catch (error) {
      // The document exists; a repeat finds it through its storage path.
      console.error("[finish-upload] failed to mark completion key", {
        workspaceId,
        documentId,
        error,
      });
    }
  };

  /** A failed check: delete the object (when nothing uses it) and refuse. */
  const refuse = async (
    response: FinishUploadResponse,
  ): Promise<FinishUploadResponse> => {
    try {
      const referenced = await isStoragePathReferenced({
        workspaceId,
        storagePath,
      });
      if (!referenced) {
        await deleteRefusedUpload({
          logicalBucket: intent.logicalBucket,
          storagePath,
        });
      }
    } catch (error) {
      console.error("[finish-upload] could not clean up refused upload", {
        workspaceId,
        error,
      });
    }
    await release();
    return response;
  };

  /** A transient failure: keep the object so a retry can finish it. */
  const giveBack = async (
    response: FinishUploadResponse,
  ): Promise<FinishUploadResponse> => {
    await release();
    return response;
  };

  const unavailable = () =>
    giveBack(
      retryable(
        503,
        "UPLOAD_FINISH_UNAVAILABLE",
        "Unable to finish the upload right now. Try again.",
      ),
    );

  // An earlier finish may have recorded the document and then stopped before
  // marking the key (or the previous browser path recorded it).
  const existingId = await findDocumentByStoragePath({
    workspaceId,
    storagePath,
  });
  if (existingId) {
    await complete(existingId);
    return repeatResponse(access, existingId, replacing);
  }

  // Edit right on the destination.
  const editRight =
    access.kind === "session"
      ? await checkEditRight(
          access.supabase,
          workspaceId,
          destination.dataRoomId,
        )
      : await checkCallerEditRight(access.caller, destination.dataRoomId);
  if (editRight.status === "unavailable") {
    console.error("[finish-upload] permission check failed", {
      workspaceId,
      error: editRight.error,
    });
    return giveBack(
      retryable(
        503,
        "UPLOAD_FINISH_UNAVAILABLE",
        "Unable to verify upload permissions",
      ),
    );
  }
  if (editRight.status === "denied") {
    return refuse(
      failure(403, "FORBIDDEN", "Forbidden: Insufficient permissions"),
    );
  }

  // A redaction is made from one exact file. Saved over its document, the
  // document keeps the folder it is in, which may no longer be the one in the
  // storage path.
  const redactsInPlace = replacing && request.purpose === "redaction";
  if (request.purpose === "redaction" && !request.expectedStoragePath) {
    const { status, code, error } = REDACTION_SOURCE_REQUIRED;
    return refuse(failure(status, code, error));
  }

  // Destination folder or room in this workspace.
  const destinationCheck =
    access.kind === "session"
      ? await checkDestination(
          access.supabase,
          workspaceId,
          redactsInPlace ? { ...destination, folderId: null } : destination,
        )
      : await checkCallerDestination(access.caller, destination);
  if (!destinationCheck.ok) {
    return destinationCheck.unavailable
      ? unavailable()
      : refuse(destinationCheck.response);
  }

  // The document being replaced, if any. A caller never replaces: the
  // versioning service runs only for a session.
  let currentDocumentSizeBytes: number | null = null;
  if (intent.replaceDocumentId && access.kind === "caller") {
    return refuse(
      failure(
        400,
        "REPLACEMENT_NOT_SUPPORTED",
        "Replacing a document is not available here",
      ),
    );
  }
  if (intent.replaceDocumentId && access.kind === "session") {
    const { data: target, error } = await access.supabase
      .from("documents")
      .select("id, workspace_id, data_room_id, size_bytes, storage_path")
      .eq("id", intent.replaceDocumentId)
      .maybeSingle();
    if (error) return unavailable();
    if (!target) {
      return refuse(
        failure(404, "REPLACEMENT_NOT_FOUND", "Replacement document not found"),
      );
    }
    if (
      target.workspace_id !== workspaceId ||
      (target.data_room_id ?? null) !== destination.dataRoomId
    ) {
      return refuse(
        failure(
          400,
          "REPLACEMENT_SCOPE_MISMATCH",
          "Replacement document scope mismatch",
        ),
      );
    }
    currentDocumentSizeBytes = target.size_bytes ?? 0;
  }

  // Type allowlist, then the stored object: size and real type.
  const extension = fileExtensionOf(intent.filename);
  if (!isSupportedUploadExtension(extension)) {
    return refuse(
      failure(400, "UNSUPPORTED_FILE_TYPE", "Unsupported file type"),
    );
  }
  if (request.purpose === "redaction" && !isPdfExtension(extension)) {
    return refuse(
      failure(400, "UNSUPPORTED_FILE_TYPE", "A redacted copy must be a PDF"),
    );
  }

  const stored = await checkStoredUpload({
    logicalBucket: intent.logicalBucket,
    storagePath,
    extension,
    expectedSizeBytes: intent.sizeBytes,
  });
  if (!stored.ok) {
    if (stored.reason === "unavailable") return unavailable();
    const rule = STORED_CHECK_FAILURES[stored.reason];
    const response = failure(rule.status, rule.code, rule.message(extension));
    return stored.reason === "missing" ? giveBack(response) : refuse(response);
  }

  // Plan limits with the stored size.
  const planCheck = await assertDocumentUploadAllowed({
    workspaceId,
    filename: intent.filename,
    sizeBytes: stored.sizeBytes,
    currentDocumentSizeBytes,
  });
  if (!planCheck.ok) {
    const response = failure(
      planCheck.status,
      planCheck.code,
      planCheck.message,
    );
    return planCheck.status >= 500
      ? giveBack({ ...response, body: { ...response.body, retryable: true } })
      : refuse(response);
  }

  // A redacted copy is saved only while its source is still a document's
  // current file. A replacement is checked by its own update.
  if (
    request.purpose === "redaction" &&
    request.expectedStoragePath &&
    !replacing
  ) {
    const sourceDocumentId = await findDocumentByStoragePath({
      workspaceId,
      storagePath: request.expectedStoragePath,
    });
    if (!sourceDocumentId) {
      const { status, code, error } = REDACTION_SOURCE_CHANGED;
      return refuse(failure(status, code, error));
    }
  }

  // Record the document.
  const shouldProcess =
    request.purpose === "upload" &&
    (isActiveConvertibleExtension(extension) || isPdfExtension(extension));
  const conversionStatus = shouldProcess ? "pending" : "completed";
  const numPages =
    request.purpose === "redaction" ? (request.numPages ?? null) : null;

  let document: FinishedDocument;
  // Set when this finish replaced the current file of an existing document.
  let replacedFile: { previousStoragePath: string | null } | null = null;
  if (access.kind === "caller") {
    const recorded = await recordCallerDocument({
      caller: access.caller,
      destination,
      storagePath,
      title: intent.filename,
      fileType: extension,
      sizeBytes: stored.sizeBytes,
      numPages,
      conversionStatus,
    });
    if (recorded.kind === "refused") return refuse(recorded.response);
    if (recorded.kind === "unavailable") return giveBack(recorded.response);
    if (recorded.kind === "ambiguous") {
      // The insert may have committed.
      const nowRecorded = await findDocumentByStoragePath({
        workspaceId,
        storagePath,
      }).catch(() => null);
      if (!nowRecorded) {
        return giveBack(
          retryable(500, "UPLOAD_FINISH_FAILED", "Failed to index document"),
        );
      }
      document = {
        id: nowRecorded,
        folderId: destination.folderId,
        dataRoomId: destination.dataRoomId,
        conversionStatus,
      };
    } else {
      document = recorded.document;
      if (recorded.replayed) {
        // Recorded by an earlier finish of the same object.
        await complete(document.id);
        return success({
          document,
          replaced: false,
          repeated: true,
          conversionStarted: false,
        });
      }
    }
  } else if (intent.replaceDocumentId) {
    replacedFile = { previousStoragePath: null };
    const replaced = await recordReplacement({
      workspaceId,
      documentId: intent.replaceDocumentId,
      storagePath,
      conversionStatus,
      sizeBytes: stored.sizeBytes,
      numPages,
      title: intent.filename,
      fileType: extension,
      destination,
      ...(redactsInPlace
        ? {
            expectedStoragePath: request.expectedStoragePath,
            nameFromCurrent: ensurePdfFileName,
            editorUserId: userId,
          }
        : {}),
    });
    if (!replaced.ok) {
      if (replaced.kind === "refused") return refuse(replaced.response);
      // Ambiguous: the replacement may have been written.
      const nowCurrent = await findDocumentByStoragePath({
        workspaceId,
        storagePath,
      }).catch(() => null);
      if (nowCurrent) {
        document = {
          id: nowCurrent,
          folderId: destination.folderId,
          dataRoomId: destination.dataRoomId,
          conversionStatus,
        };
      } else {
        return giveBack(
          retryable(500, "UPLOAD_FINISH_FAILED", "Failed to replace document"),
        );
      }
    } else {
      document = replaced.document;
      replacedFile = { previousStoragePath: replaced.previousStoragePath };
    }
  } else {
    // One document per name in a folder. A replacement carries its document's
    // id; everything else needs a free name.
    const sibling = await findSiblingTitleConflict({
      client: access.supabase,
      workspaceId,
      dataRoomId: destination.dataRoomId,
      folderId: destination.folderId,
      excludeDocumentId: "00000000-0000-0000-0000-000000000000",
      title: intent.filename,
    });
    if (!sibling.ok) return unavailable();
    if (sibling.hasConflict) {
      return refuse(
        failure(
          409,
          "DOCUMENT_NAME_TAKEN",
          "A document with this name already exists in this location.",
        ),
      );
    }

    const { data: inserted, error: insertError } = await access.supabase
      .from("documents")
      .insert({
        workspace_id: workspaceId,
        folder_id: destination.folderId,
        data_room_id: destination.dataRoomId,
        title: intent.filename,
        file_type: extension,
        storage_path: storagePath,
        converted_storage_path: null,
        conversion_claim_id: null,
        size_bytes: stored.sizeBytes,
        num_pages: numPages,
        created_by: userId,
        conversion_status: conversionStatus,
      })
      .select(DOCUMENT_SELECT)
      .single();

    if (insertError || !inserted) {
      if (insertError?.code === "23505") {
        return refuse(
          failure(
            409,
            "DOCUMENT_NAME_TAKEN",
            "A document with this name already exists in this location.",
          ),
        );
      }
      if (insertError?.code === "42501") {
        return refuse(
          failure(403, "FORBIDDEN", "Forbidden: Insufficient permissions"),
        );
      }
      // Ambiguous: the insert may have committed.
      const nowRecorded = await findDocumentByStoragePath({
        workspaceId,
        storagePath,
      }).catch(() => null);
      if (!nowRecorded) {
        console.error("[finish-upload] document insert failed", {
          workspaceId,
          code: insertError?.code ?? null,
        });
        return giveBack(
          retryable(500, "UPLOAD_FINISH_FAILED", "Failed to index document"),
        );
      }
      document = {
        id: nowRecorded,
        folderId: destination.folderId,
        dataRoomId: destination.dataRoomId,
        conversionStatus,
      };
    } else {
      document = toFinishedDocument(inserted);
    }
  }

  await complete(document.id);

  // Start the conversion through the existing queue.
  let conversionStarted = false;
  if (document.conversionStatus === "pending") {
    try {
      const admission = admitDocumentProcessingJob({
        documentId: document.id,
        workspaceId,
      });
      conversionStarted = admission.accepted;
      deps.runAfterResponse(async () => {
        try {
          await admission.completion;
        } catch (error) {
          console.error("[finish-upload] background processing failed", {
            documentId: document.id,
            workspaceId,
            error,
          });
        }
      });
    } catch (error) {
      console.error("[finish-upload] could not start conversion", {
        documentId: document.id,
        workspaceId,
        error,
      });
    }
  }

  const hookActor =
    access.kind === "caller"
      ? callerAuditActor(access.caller)
      : { type: "member" as const, userId };
  deps.runAfterResponse(() =>
    runExtensionHook("document.uploadFinished", {
      workspaceId,
      documentId: document.id,
      dataRoomId: document.dataRoomId,
      actor: hookActor,
    }),
  );
  if (replacedFile) {
    // Item 18: stale derived content of the replaced file, the cleanup job,
    // and `document.redacted` / `document.replaced` for the add-on.
    await recordDocumentFileChange(
      {
        kind: request.purpose === "redaction" ? "redacted" : "replaced",
        workspaceId,
        documentId: document.id,
        dataRoomId: document.dataRoomId,
        previousStoragePath: replacedFile.previousStoragePath,
        storagePath,
        actor: hookActor,
        ...(access.kind === "caller"
          ? { actorDisplay: callerAuditActorDisplay(access.caller) }
          : {}),
      },
      { runAfterResponse: deps.runAfterResponse },
    );
  }

  return success({
    document,
    replaced: replacing,
    repeated: false,
    conversionStarted,
  });
};

// ---------------------------------------------------------------------------
// Recording a caller's upload
// ---------------------------------------------------------------------------

/**
 * `insert_uploaded_document_for_caller` from
 * 20261222100200_folder_document_services.sql, through a narrow local schema
 * (the generated database types are regenerated once at integration).
 */
type CallerUploadDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      insert_uploaded_document_for_caller: {
        Args: {
          p_user_id: string;
          p_actor: Json;
          p_workspace_id: string;
          p_data_room_id: string | null;
          p_folder_id: string | null;
          p_title: string;
          p_file_type: string;
          p_storage_path: string;
          p_size_bytes: number;
          p_num_pages: number | null;
          p_conversion_status: string;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const callerUploadAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    replayed: z.boolean(),
    document: z.object({
      id: z.string(),
      folder_id: z.string().nullable(),
      data_room_id: z.string().nullable(),
      conversion_status: z.string(),
    }),
  }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);

/** Refusals of the SQL function, as finish-upload answers them. */
const CALLER_UPLOAD_REFUSALS: Record<
  string,
  { status: number; code: string; error: string }
> = {
  FORBIDDEN: {
    status: 403,
    code: "FORBIDDEN",
    error: "Forbidden: Insufficient permissions",
  },
  NOT_FOUND: {
    status: 404,
    code: "UPLOAD_DESTINATION_NOT_FOUND",
    error: "The destination folder no longer exists in this workspace",
  },
  DOCUMENT_NAME_TAKEN: {
    status: 409,
    code: "DOCUMENT_NAME_TAKEN",
    error: "A document with this name already exists in this location.",
  },
  DELETION_IN_PROGRESS: {
    status: 409,
    code: "UPLOAD_DESTINATION_DELETING",
    error: "The destination is being deleted.",
  },
  INVALID_INPUT: {
    status: 400,
    code: "UPLOAD_INTENT_MISMATCH",
    error: "Upload intent does not match this upload",
  },
  INVALID_CALLER: {
    status: 400,
    code: "INVALID_CALLER",
    error: "The caller is not valid.",
  },
};

type CallerDocumentRecord =
  | { kind: "recorded"; document: FinishedDocument; replayed: boolean }
  | { kind: "refused"; response: FinishUploadResponse }
  | { kind: "unavailable"; response: FinishUploadResponse }
  | { kind: "ambiguous" };

const recordCallerDocument = async (params: {
  caller: ServiceCaller;
  destination: UploadDestination;
  storagePath: string;
  title: string;
  fileType: string;
  sizeBytes: number;
  numPages: number | null;
  conversionStatus: string;
}): Promise<CallerDocumentRecord> => {
  const { caller } = params;
  try {
    const client =
      createSupabaseServiceClient() as unknown as SupabaseClient<CallerUploadDatabase>;
    const { data, error } = await client.rpc(
      "insert_uploaded_document_for_caller",
      {
        p_user_id: caller.userId,
        p_actor: callerAuditActorJson(caller),
        p_workspace_id: caller.workspaceId,
        p_data_room_id: params.destination.dataRoomId,
        p_folder_id: params.destination.folderId,
        p_title: params.title,
        p_file_type: params.fileType,
        p_storage_path: params.storagePath,
        p_size_bytes: params.sizeBytes,
        p_num_pages: params.numPages,
        p_conversion_status: params.conversionStatus,
      },
    );
    if (error) {
      console.error("[finish-upload] caller document insert failed", {
        workspaceId: caller.workspaceId,
        code: error.code ?? null,
      });
      return { kind: "ambiguous" };
    }
    const answer = callerUploadAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[finish-upload] caller document insert: bad answer", {
        workspaceId: caller.workspaceId,
      });
      return { kind: "ambiguous" };
    }
    if (!answer.data.ok) {
      const rule = CALLER_UPLOAD_REFUSALS[answer.data.code];
      if (!rule) {
        console.error("[finish-upload] caller document insert refused", {
          workspaceId: caller.workspaceId,
          code: answer.data.code,
        });
        return {
          kind: "unavailable",
          response: retryable(
            500,
            "UPLOAD_FINISH_FAILED",
            "Failed to index document",
          ),
        };
      }
      return {
        kind: "refused",
        response: failure(rule.status, rule.code, rule.error),
      };
    }
    return {
      kind: "recorded",
      document: toFinishedDocument(answer.data.document),
      replayed: answer.data.replayed,
    };
  } catch (error) {
    console.error("[finish-upload] caller document insert failed", {
      workspaceId: caller.workspaceId,
      error,
    });
    return { kind: "ambiguous" };
  }
};

export type CallerUploadFinishInput = {
  storagePath: string;
  intentToken: string;
};

export type CallerFinishedUpload = {
  document: FinishedDocument;
  /** True when an earlier finish of the same upload recorded the document. */
  repeated: boolean;
  /** True when this finish started the document's conversion. */
  conversionStarted: boolean;
};

/**
 * `finishDocumentUpload` for an explicit caller, as a service result. Safe
 * to repeat: the same upload always finishes into one document.
 */
export const finishDocumentUploadForCaller = async (
  caller: ServiceCaller,
  input: CallerUploadFinishInput,
  deps: FinishUploadDependencies,
): Promise<ServiceResult<CallerFinishedUpload>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const result = await finishDocumentUpload(
    {
      workspaceId: parsedCaller.caller.workspaceId,
      storagePath: input.storagePath,
      intentToken: input.intentToken,
      purpose: "upload",
    },
    deps,
    parsedCaller.caller,
  );
  const body = result.body as {
    ok?: boolean;
    code?: unknown;
    error?: unknown;
    document?: FinishedDocument;
    repeated?: boolean;
    conversionStarted?: boolean;
  };
  if (result.status === 200 && body.ok === true && body.document) {
    return serviceOk({
      document: body.document,
      repeated: body.repeated === true,
      conversionStarted: body.conversionStarted === true,
    });
  }
  return serviceFailure(
    result.status,
    typeof body.code === "string" ? body.code : "UPLOAD_FINISH_FAILED",
    typeof body.error === "string" ? body.error : "Upload failed",
  );
};

type ReplacementResult =
  | { ok: true; document: FinishedDocument; previousStoragePath: string | null }
  | { ok: false; kind: "refused"; response: FinishUploadResponse }
  | { ok: false; kind: "ambiguous" };

/** Replaces the current file through the versioning service (as before). */
const recordReplacement = async (params: {
  workspaceId: string;
  documentId: string;
  storagePath: string;
  conversionStatus: string;
  sizeBytes: number;
  numPages: number | null;
  title: string;
  fileType: string;
  destination: UploadDestination;
  /** See `replaceWithVersioning`. */
  expectedStoragePath?: string;
  nameFromCurrent?: (currentTitle: string) => string;
  editorUserId?: string;
}): Promise<ReplacementResult> => {
  try {
    const result = await replaceWithVersioning({
      workspaceId: params.workspaceId,
      documentId: params.documentId,
      expectedStoragePath: params.expectedStoragePath,
      nameFromCurrent: params.nameFromCurrent,
      editorUserId: params.editorUserId,
      uploaded: {
        storagePath: params.storagePath,
        convertedStoragePath: null,
        conversionStatus: params.conversionStatus,
        sizeBytes: params.sizeBytes,
        numPages: params.numPages,
        title: params.title,
        fileType: params.fileType,
        folderId: params.destination.folderId,
        dataRoomId: params.destination.dataRoomId,
      },
    });
    const updated = result.document as {
      id?: string;
      folder_id?: string | null;
      data_room_id?: string | null;
      conversion_status?: string;
    } | null;
    return {
      ok: true,
      document: {
        id: updated?.id ?? params.documentId,
        folderId: updated
          ? (updated.folder_id ?? null)
          : params.destination.folderId,
        dataRoomId: updated?.data_room_id ?? params.destination.dataRoomId,
        conversionStatus: updated?.conversion_status ?? params.conversionStatus,
      },
      previousStoragePath: result.previousStoragePath ?? null,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "STORAGE_QUOTA_EXCEEDED") {
      return {
        ok: false,
        kind: "refused",
        response: failure(
          409,
          "STORAGE_LIMIT_EXCEEDED",
          "Replacing this file would exceed your included storage limit.",
        ),
      };
    }
    if (error instanceof Error && error.name === "FREE_PLAN_PDF_ONLY") {
      return {
        ok: false,
        kind: "refused",
        response: failure(403, "FREE_PLAN_PDF_ONLY", error.message),
      };
    }
    if (error instanceof VersioningPreMutationConflictError) {
      return {
        ok: false,
        kind: "refused",
        response: failure(
          409,
          "DOCUMENT_DELETION_IN_PROGRESS",
          "This document is currently being deleted.",
        ),
      };
    }
    if (isDocumentVersioningError(error) && error.code === "edit_right_lost") {
      return {
        ok: false,
        kind: "refused",
        response: failure(
          403,
          "FORBIDDEN",
          "You can no longer edit this document, so nothing was saved.",
        ),
      };
    }
    if (isDocumentVersioningError(error) && error.code === "document_moved") {
      return {
        ok: false,
        kind: "refused",
        response: failure(
          409,
          "REPLACEMENT_MOVED",
          "The file to replace is no longer in this folder.",
        ),
      };
    }
    if (isDocumentVersioningError(error) && error.code === "version_changed") {
      const refusal = REDACTION_SOURCE_CHANGED;
      return {
        ok: false,
        kind: "refused",
        response: failure(refusal.status, refusal.code, refusal.error),
      };
    }
    if (
      isDocumentVersioningError(error) &&
      (error.code === "document_not_found" ||
        error.code === "document_scope_mismatch")
    ) {
      return {
        ok: false,
        kind: "refused",
        response: failure(404, "REPLACEMENT_NOT_FOUND", "Not found"),
      };
    }
    console.error("[finish-upload] replacement failed", {
      workspaceId: params.workspaceId,
      documentId: params.documentId,
      error,
    });
    return { ok: false, kind: "ambiguous" };
  }
};

type ReplacementUploadCheck =
  | { ok: true; sizeBytes: number }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * For `/api/documents/versioning/replace`. With `UPLOAD_FINISH_MODE=server`
 * it reads the replacement's size from storage and checks its real type
 * against the claimed file type; the route then records the stored size. In
 * client mode it returns the claimed size unchanged, as before. Nothing is
 * deleted here: the caller passed the path, so it is not proven to be a fresh
 * upload.
 */
export const verifyReplacementUpload = async (params: {
  workspaceId: string;
  storagePath: string;
  dataRoomId: string | null;
  fileType: string;
  claimedSizeBytes: number;
}): Promise<ReplacementUploadCheck> => {
  if (!usesServerUploadFinish()) {
    return { ok: true, sizeBytes: params.claimedSizeBytes };
  }

  const destination = parseDocumentUploadPath(
    params.storagePath,
    params.workspaceId,
  );
  if (!destination || destination.dataRoomId !== params.dataRoomId) {
    return { ok: false, status: 400, body: { error: "Invalid storagePath" } };
  }

  const extension = params.fileType.trim().toLowerCase().replace(/^\./, "");
  if (!isSupportedUploadExtension(extension)) {
    return {
      ok: false,
      status: 400,
      body: { error: "Unsupported file type", code: "UNSUPPORTED_FILE_TYPE" },
    };
  }

  const stored = await checkStoredUpload({
    logicalBucket: destination.logicalBucket,
    storagePath: params.storagePath,
    extension,
    expectedSizeBytes: null,
  });
  if (stored.ok) return { ok: true, sizeBytes: stored.sizeBytes };
  if (stored.reason === "unavailable") {
    return {
      ok: false,
      status: 503,
      body: {
        error: "Unable to verify the uploaded file right now. Try again.",
        code: "UPLOAD_FINISH_UNAVAILABLE",
      },
    };
  }
  const rule = STORED_CHECK_FAILURES[stored.reason];
  // 400 keeps the previous browser cleanup (it deletes its own upload on a
  // proven pre-mutation rejection).
  return {
    ok: false,
    status: 400,
    body: { error: rule.message(extension), code: rule.code },
  };
};
