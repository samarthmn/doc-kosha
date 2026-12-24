import "server-only";

import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
  isSupportedUploadExtension,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { assertDocumentUploadAllowed } from "@/modules/billing/server/planGuards";
import { findSiblingTitleConflict } from "@/server/documentMetadataMutation";
import {
  parseServiceCaller,
  serviceConflict,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import { presignPutObject } from "@/server/storage";
import {
  buildStoragePath,
  buildUniqueUploadFilename,
} from "@/server/storage/storagePaths";
import { signSingleUploadIntent } from "@/server/storage/uploadIntent";
import {
  checkCallerEditRight,
  fileExtensionOf,
} from "@/server/uploadVerification";
import { trackWorkspaceBandwidth } from "@/server/workspaceUsage";

// Starting a document upload for an explicit caller (Pre-AI, item 2).
//
// The caller's counterpart of `/api/storage/upload-url` for documents: the
// same checks (edit right on the destination, the room in the caller's
// workspace, the file type, the plan limits with the declared size) run for
// the caller's user through the service role, then the server hands out a
// presigned PUT URL and an upload intent signed for this caller. The upload
// is finished with `finishDocumentUploadForCaller` (finishUpload.ts), which
// accepts only an intent signed for the same caller and checks everything
// again against the stored object.
//
// The browser's upload routes are not changed and do not call this module.
// A caller cannot replace a document here; replacement stays in the app.

/** The presigned URL's lifetime, as `/api/storage/upload-url` gives it. */
const UPLOAD_URL_TTL_SECONDS = 60 * 60;
/** Same as `/api/storage/upload-url`; the PUT must send it unchanged. */
const UPLOAD_CACHE_CONTROL = "3600";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const nullableUuidSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase())
  .nullish()
  .transform((value) => value ?? null);

/** Same rule as the file name of `/api/storage/upload-url`. */
const fileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.includes("..") &&
      !value.includes("/") &&
      !value.includes("\\"),
    { message: "Invalid file name" },
  );

const startUploadInputSchema = z
  .object({
    /** Null (or omitted) for the workspace's documents outside rooms. */
    dataRoomId: nullableUuidSchema,
    /** Null (or omitted) for the top level. */
    folderId: nullableUuidSchema,
    fileName: fileNameSchema,
    contentType: z.string().trim().min(1).max(255),
    sizeBytes: z.number().int().positive(),
  })
  .strict();

export type StartDocumentUploadInput = z.input<typeof startUploadInputSchema>;

export type DocumentUploadTicket = {
  uploadUrl: string;
  method: "PUT";
  /** Headers the PUT must send unchanged. The body must be `sizeBytes` long. */
  headers: Readonly<Record<string, string>>;
  storagePath: string;
  /** Opaque; pass it to `finishDocumentUploadForCaller` unchanged. */
  intentToken: string;
  /** When the upload URL stops working. */
  expiresAt: string;
};

/**
 * Checks the destination, type, size and plan limits for the caller's user,
 * then returns where to PUT the file and the intent to finish it with.
 * Refuses a file whose name is already taken in the destination folder
 * (ignoring case), so the room's lists keep one entry per name.
 */
export const startDocumentUpload = async (
  caller: ServiceCaller,
  input: StartDocumentUploadInput,
): Promise<ServiceResult<{ upload: DocumentUploadTicket }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const parsed = startUploadInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput();
  const { dataRoomId, folderId, fileName, contentType, sizeBytes } =
    parsed.data;
  const workspaceId = who.workspaceId;

  const extension = fileExtensionOf(fileName);
  if (!isSupportedUploadExtension(extension)) {
    return serviceFailure(
      400,
      "UNSUPPORTED_FILE_TYPE",
      "Unsupported file type",
    );
  }

  try {
    // Edit right on the destination (a room of another workspace is denied).
    const right = await checkCallerEditRight(who, dataRoomId);
    if (right.status === "unavailable") {
      console.error("[documents/start-upload] permission check failed", {
        workspaceId,
        error: right.error,
      });
      return serviceFailure(
        503,
        "SERVICE_UNAVAILABLE",
        "Unable to verify upload permissions",
      );
    }
    if (right.status === "denied") {
      return serviceForbidden("Forbidden: Insufficient permissions");
    }

    // The destination folder belongs to the same room (or to the workspace's
    // documents outside rooms).
    const supabase = createSupabaseServiceClient();
    if (folderId) {
      const { data: folder, error } = await supabase
        .from("folders")
        .select("id, workspace_id, data_room_id")
        .eq("id", folderId)
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      if (error) {
        return serviceFailure(
          503,
          "SERVICE_UNAVAILABLE",
          "Unable to check the destination folder",
        );
      }
      if (!folder || (folder.data_room_id ?? null) !== dataRoomId) {
        return serviceNotFound("Destination folder not found");
      }
    }

    // Early name check; the finish checks again inside its transaction.
    const conflict = await findSiblingTitleConflict({
      client: supabase,
      workspaceId,
      dataRoomId,
      folderId,
      excludeDocumentId: "00000000-0000-0000-0000-000000000000",
      title: fileName,
    });
    if (!conflict.ok) {
      console.error("[documents/start-upload] name check failed", {
        workspaceId,
        error: conflict.error,
      });
      return serviceFailure(
        503,
        "SERVICE_UNAVAILABLE",
        "Unable to check the destination folder",
      );
    }
    if (conflict.hasConflict) {
      return serviceConflict(
        "A document with this name already exists in this location.",
        "DOCUMENT_NAME_TAKEN",
      );
    }

    // Plan limits with the declared size; the finish checks the stored size.
    const planCheck = await assertDocumentUploadAllowed({
      workspaceId,
      filename: fileName,
      sizeBytes,
      currentDocumentSizeBytes: null,
    });
    if (!planCheck.ok) {
      return serviceFailure(
        planCheck.status,
        planCheck.code,
        planCheck.message,
      );
    }

    const assetKind = dataRoomId ? "data-room-document" : "document";
    const logicalBucket = dataRoomId
      ? DATA_ROOM_STORAGE_BUCKET_NAME
      : STORAGE_BUCKET_NAME;
    const storagePath = buildStoragePath({
      assetKind,
      workspaceId,
      filename: buildUniqueUploadFilename(
        fileName,
        randomBytes(6).toString("hex"),
      ),
      folderId,
      dataRoomId,
    });

    const expiresAt = new Date(
      Date.now() + UPLOAD_URL_TTL_SECONDS * 1000,
    ).toISOString();
    const uploadUrl = await presignPutObject({
      logicalBucket,
      path: storagePath,
      contentType,
      contentLengthBytes: sizeBytes,
      cacheControl: UPLOAD_CACHE_CONTROL,
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    });

    // Presigned PUT counts as one estimated Class A op, as in the app.
    void trackWorkspaceBandwidth(workspaceId, 0, 0, { r2ClassAOps: 1 });

    const intentToken = signSingleUploadIntent(
      {
        userId: who.userId,
        workspaceId,
        assetKind,
        logicalBucket,
        storagePath,
        filename: fileName,
        sizeBytes,
        replaceDocumentId: null,
        currentDocumentSizeBytes: null,
      },
      who,
    );

    return serviceOk({
      upload: {
        uploadUrl,
        method: "PUT" as const,
        headers: {
          "Content-Type": contentType,
          "Cache-Control": UPLOAD_CACHE_CONTROL,
        },
        storagePath,
        intentToken,
        expiresAt,
      },
    });
  } catch (error) {
    console.error("[documents/start-upload] unexpected error", {
      workspaceId,
      error,
    });
    return serviceFailure(500, "SERVER_ERROR", "Server error");
  }
};
