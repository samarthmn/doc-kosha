import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  uploadMultipartPart,
} from "./r2Multipart";
import {
  deleteObjectsByPrefix,
  headObject,
  presignGetObject,
  putBuffer,
} from "./r2";
import { downloadToBufferBounded } from "./boundedObject";
import { ROOM_ZIP_ARCHIVE_BUCKET } from "./r2Keys";

/**
 * Storage for background room ZIPs (Sprint 3, task 16).
 *
 * Everything of one job lives under its own prefix, one folder per run (a
 * retry or a new request starts a new run):
 *
 *   room-zip-archives/workspaces/<workspace>/room-zips/<job>/<run>/archive.zip
 *   room-zip-archives/workspaces/<workspace>/room-zips/<job>/<run>/scratch/…
 *
 * `scratch/` holds what the writer carries between steps: the file plan, the
 * archive bytes not yet uploaded as a part, and the central-directory records
 * of finished files. A whole run is deleted by its prefix.
 */

export { ROOM_ZIP_ARCHIVE_BUCKET };

/** How long a download URL for a ready archive stays valid. */
export const ROOM_ZIP_DOWNLOAD_URL_TTL_SECONDS = 5 * 60;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCRATCH_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const requireUuid = (value: string, label: string): string => {
  if (!UUID_PATTERN.test(value)) {
    throw new Error(`Room ZIP storage: invalid ${label}`);
  }
  return value.toLowerCase();
};

export const roomZipJobPrefix = (workspaceId: string, jobId: string): string =>
  `workspaces/${requireUuid(workspaceId, "workspace id")}/room-zips/${requireUuid(jobId, "job id")}/`;

export const roomZipRunPrefix = (
  workspaceId: string,
  jobId: string,
  runId: string,
): string =>
  `${roomZipJobPrefix(workspaceId, jobId)}${requireUuid(runId, "run id")}/`;

export const roomZipArchivePath = (
  workspaceId: string,
  jobId: string,
  runId: string,
): string => `${roomZipRunPrefix(workspaceId, jobId, runId)}archive.zip`;

export const roomZipScratchPath = (
  workspaceId: string,
  jobId: string,
  runId: string,
  name: string,
): string => {
  if (!SCRATCH_NAME_PATTERN.test(name)) {
    throw new Error("Room ZIP storage: invalid scratch name");
  }
  return `${roomZipRunPrefix(workspaceId, jobId, runId)}scratch/${name}`;
};

type StorageFailure = { ok: false; status: number; message: string };

export const putRoomZipScratch = (
  path: string,
  body: Uint8Array,
  contentType = "application/octet-stream",
) =>
  putBuffer({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path,
    body,
    contentType,
  });

/** Reads a scratch object that must be exactly `expectedBytes` long. */
export const readRoomZipScratch = async (
  path: string,
  expectedBytes: number,
): Promise<{ ok: true; bytes: Buffer } | StorageFailure> => {
  if (expectedBytes === 0) return { ok: true, bytes: Buffer.alloc(0) };
  const result = await downloadToBufferBounded({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path,
    maxBytes: expectedBytes,
  });
  if (!result.ok) return result;
  if (result.buffer.byteLength !== expectedBytes) {
    return {
      ok: false,
      status: 409,
      message: "Scratch object has an unexpected size",
    };
  }
  return { ok: true, bytes: result.buffer };
};

/** Reads a scratch object of unknown size, up to `maxBytes`. */
export const readRoomZipScratchUpTo = (path: string, maxBytes: number) =>
  downloadToBufferBounded({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path,
    maxBytes,
  });

export const deleteRoomZipRunObjects = (
  workspaceId: string,
  jobId: string,
  runId: string,
) =>
  deleteObjectsByPrefix({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    pathPrefix: roomZipRunPrefix(workspaceId, jobId, runId),
  });

/** Removes what the writer carried between steps, once the archive is done. */
export const deleteRoomZipScratchObjects = (
  workspaceId: string,
  jobId: string,
  runId: string,
) =>
  deleteObjectsByPrefix({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    pathPrefix: `${roomZipRunPrefix(workspaceId, jobId, runId)}scratch/`,
  });

export const deleteRoomZipJobObjects = (workspaceId: string, jobId: string) =>
  deleteObjectsByPrefix({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    pathPrefix: roomZipJobPrefix(workspaceId, jobId),
  });

export const startRoomZipArchiveUpload = (path: string) =>
  createMultipartUpload({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path,
    contentType: "application/zip",
    cacheControl: "private, no-store",
  });

export const uploadRoomZipArchivePart = (options: {
  path: string;
  uploadId: string;
  partNumber: number;
  body: Uint8Array;
  signal?: AbortSignal;
}) =>
  uploadMultipartPart({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    ...options,
  });

export const completeRoomZipArchiveUpload = (options: {
  path: string;
  uploadId: string;
  parts: { partNumber: number; etag: string }[];
}) =>
  completeMultipartUpload({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path: options.path,
    uploadId: options.uploadId,
    parts: options.parts.map((part) => ({
      PartNumber: part.partNumber,
      ETag: part.etag,
    })),
  });

export const abortRoomZipArchiveUpload = (options: {
  path: string;
  uploadId: string;
}) =>
  abortMultipartUpload({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path: options.path,
    uploadId: options.uploadId,
  });

/** The archive's size in storage, or a failure (404 when it is gone). */
export const headRoomZipArchive = async (
  path: string,
): Promise<{ ok: true; byteLength: number | null } | StorageFailure> => {
  const head = await headObject({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path,
  });
  if (!head.ok) return head;
  return {
    ok: true,
    byteLength:
      typeof head.contentLength === "number" ? head.contentLength : null,
  };
};

/**
 * A short-lived download URL for a ready archive. `fileName` must already be
 * a safe ASCII file name.
 */
export const presignRoomZipArchive = (path: string, fileName: string) =>
  presignGetObject({
    logicalBucket: ROOM_ZIP_ARCHIVE_BUCKET,
    path,
    expiresInSeconds: ROOM_ZIP_DOWNLOAD_URL_TTL_SECONDS,
    responseContentDisposition: `attachment; filename="${fileName}"`,
    responseContentType: "application/zip",
  });
