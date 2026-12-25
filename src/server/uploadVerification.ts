import "server-only";

import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
  isSupportedUploadExtension,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { ServiceCaller } from "@/server/serviceCaller";
import {
  deleteObject,
  downloadToBuffer,
  headObject,
  type LogicalBucket,
} from "@/server/storage";
import {
  assertMultipartIntentMatches,
  isDocumentMultipartIntent,
  verifyMultipartUploadIntent,
} from "@/server/storage/multipartIntent";
import { resolveMultipartAccessWithRetry } from "@/server/storage/multipartAccess";
import { verifySingleUploadIntent } from "@/server/storage/uploadIntent";

// Server-side checks for a finished document upload (Sprint 3, task 12):
// the signed upload intent, where the storage path says the file goes, the
// stored object (it exists, its size), and the real file type read from the
// first bytes. Nothing here writes to the database.
//
// Pre-AI, item 2: `verifyDocumentUploadIntent` takes an optional caller (an
// API key or a delegated grant acting for a member). With it, only an intent
// signed for that same caller is accepted; without it, the session path is
// unchanged. `checkCallerEditRight` is the caller's edit right on an upload
// destination, judged for the caller's user through the service role.

// ---------------------------------------------------------------------------
// Upload intent
// ---------------------------------------------------------------------------

export type DocumentUploadIntent = {
  /** Which upload route issued the intent. */
  source: "multipart" | "single";
  userId: string;
  workspaceId: string;
  assetKind: "document" | "data-room-document";
  logicalBucket: LogicalBucket;
  storagePath: string;
  filename: string;
  sizeBytes: number;
  replaceDocumentId: string | null;
  currentDocumentSizeBytes: number | null;
};

type UploadIntentCheck =
  | { ok: true; intent: DocumentUploadIntent }
  | { ok: false; status: number; code: string; message: string };

/**
 * Accepts a multipart intent (from `/api/storage/multipart/initiate`) or a
 * single-upload intent (from `/api/storage/upload-url`) and checks that it
 * belongs to this user, this workspace and this storage path, and that it is
 * a document upload.
 *
 * With `caller`, only a single-upload intent signed for that caller
 * (`startDocumentUpload`) is accepted, and `userId` must be the caller's.
 */
export const verifyDocumentUploadIntent = (params: {
  intentToken: string;
  userId: string;
  workspaceId: string;
  storagePath: string;
  caller?: ServiceCaller;
}): UploadIntentCheck => {
  const invalid: UploadIntentCheck = {
    ok: false,
    status: 400,
    code: "UPLOAD_INTENT_INVALID",
    message: "Invalid or expired upload intent",
  };

  if (params.caller) {
    const caller = params.caller;
    if (caller.userId.toLowerCase() !== params.userId.toLowerCase()) {
      return invalid;
    }
    const signed = verifySingleUploadIntent(params.intentToken, caller);
    if (!signed) return invalid;
    if (
      signed.workspaceId.toLowerCase() !== params.workspaceId.toLowerCase() ||
      signed.storagePath !== params.storagePath
    ) {
      return {
        ok: false,
        status: 400,
        code: "UPLOAD_INTENT_MISMATCH",
        message: "Upload intent does not match this upload",
      };
    }
    return { ok: true, intent: { source: "single", ...signed } };
  }

  const multipart = verifyMultipartUploadIntent(params.intentToken);
  if (multipart) {
    const match = assertMultipartIntentMatches(multipart, {
      userId: params.userId,
      workspaceId: params.workspaceId,
      logicalBucket: multipart.logicalBucket,
      storagePath: params.storagePath,
      uploadId: multipart.uploadId,
    });
    if (!match.ok) {
      return {
        ok: false,
        status: match.status,
        code:
          match.status === 403
            ? "UPLOAD_INTENT_OTHER_USER"
            : "UPLOAD_INTENT_MISMATCH",
        message: match.message.replace("Multipart upload", "Upload"),
      };
    }
    if (!isDocumentMultipartIntent(multipart)) return invalid;
    return {
      ok: true,
      intent: {
        source: "multipart",
        userId: multipart.userId,
        workspaceId: multipart.workspaceId,
        assetKind: multipart.assetKind as DocumentUploadIntent["assetKind"],
        logicalBucket: multipart.logicalBucket,
        storagePath: multipart.storagePath,
        filename: multipart.filename,
        sizeBytes: multipart.sizeBytes,
        replaceDocumentId: multipart.replaceDocumentId,
        currentDocumentSizeBytes: multipart.currentDocumentSizeBytes,
      },
    };
  }

  const single = verifySingleUploadIntent(params.intentToken);
  if (!single) return invalid;
  if (single.userId !== params.userId) {
    return {
      ok: false,
      status: 403,
      code: "UPLOAD_INTENT_OTHER_USER",
      message: "Upload intent belongs to another user",
    };
  }
  if (
    single.workspaceId !== params.workspaceId ||
    single.storagePath !== params.storagePath
  ) {
    return {
      ok: false,
      status: 400,
      code: "UPLOAD_INTENT_MISMATCH",
      message: "Upload intent does not match this upload",
    };
  }
  return { ok: true, intent: { source: "single", ...single } };
};

// ---------------------------------------------------------------------------
// The caller's edit right on a destination
// ---------------------------------------------------------------------------

export type CallerEditRight =
  | { status: "allowed" }
  | { status: "denied" }
  | { status: "unavailable"; error: unknown };

// The helpers from 20261222100000_service_callers.sql are newer than the
// generated database types, so they are called through this narrow shape.
type CallerRightsClient = {
  rpc: (
    fn: "user_can_edit_data_room" | "user_can_edit_workspace_documents",
    args:
      | { p_user_id: string; p_room_id: string }
      | { p_user_id: string; p_workspace_id: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

/**
 * Whether the caller's user may add documents to a room of the caller's
 * workspace (`dataRoomId`) or to its documents outside rooms (null). Same
 * rules as `can_edit_data_room` / `can_edit_workspace_documents`, for the
 * named user. A room of another workspace is `denied`. A database error is
 * retried, then `unavailable`, so a caller can tell it from a refusal.
 */
export const checkCallerEditRight = async (
  caller: ServiceCaller,
  dataRoomId: string | null,
): Promise<CallerEditRight> =>
  resolveMultipartAccessWithRetry(async () => {
    const supabase = createSupabaseServiceClient();
    const rights = supabase as unknown as CallerRightsClient;
    if (dataRoomId) {
      const room = await supabase
        .from("data_rooms")
        .select("id")
        .eq("id", dataRoomId)
        .eq("workspace_id", caller.workspaceId)
        .maybeSingle();
      if (room.error) return { data: null, error: room.error };
      if (!room.data) return { data: false, error: null };
      const answer = await rights.rpc("user_can_edit_data_room", {
        p_user_id: caller.userId,
        p_room_id: dataRoomId,
      });
      return {
        data: answer.error ? null : answer.data === true,
        error: answer.error ?? null,
      };
    }
    const answer = await rights.rpc("user_can_edit_workspace_documents", {
      p_user_id: caller.userId,
      p_workspace_id: caller.workspaceId,
    });
    return {
      data: answer.error ? null : answer.data === true,
      error: answer.error ?? null,
    };
  });

// ---------------------------------------------------------------------------
// Destination from the storage path
// ---------------------------------------------------------------------------

export type UploadDestination = {
  logicalBucket: LogicalBucket;
  dataRoomId: string | null;
  folderId: string | null;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isSafeObjectName = (segment: string): boolean =>
  segment.length > 0 &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("\\") &&
  !segment.includes("\0");

/**
 * Reads the destination from a document storage path built by
 * `buildStoragePath`:
 * - `workspaces/<ws>/folders/<folder|root>/<file>`
 * - `workspaces/<ws>/data-rooms/<room>/folders/<folder|root>/<file>`
 * Returns null for any other shape (branding paths included).
 */
export const parseDocumentUploadPath = (
  storagePath: string,
  workspaceId: string,
): UploadDestination | null => {
  if (storagePath.includes("..") || storagePath.includes("//")) return null;
  const segments = storagePath.split("/");
  if (segments[0] !== "workspaces" || segments[1] !== workspaceId) return null;

  const folderFrom = (value: string | undefined): string | null | undefined => {
    if (value === "root") return null;
    if (value && UUID_PATTERN.test(value)) return value;
    return undefined;
  };

  if (segments.length === 5 && segments[2] === "folders") {
    const folderId = folderFrom(segments[3]);
    if (folderId === undefined || !isSafeObjectName(segments[4] ?? "")) {
      return null;
    }
    return { logicalBucket: STORAGE_BUCKET_NAME, dataRoomId: null, folderId };
  }

  if (
    segments.length === 7 &&
    segments[2] === "data-rooms" &&
    UUID_PATTERN.test(segments[3] ?? "") &&
    segments[4] === "folders"
  ) {
    const folderId = folderFrom(segments[5]);
    if (folderId === undefined || !isSafeObjectName(segments[6] ?? "")) {
      return null;
    }
    return {
      logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME,
      dataRoomId: segments[3] as string,
      folderId,
    };
  }

  return null;
};

// ---------------------------------------------------------------------------
// Real file type from the first bytes
// ---------------------------------------------------------------------------

/** How many leading bytes the type check reads. */
const UPLOAD_SNIFF_BYTES = 4096;

type SniffedFileKind =
  | "pdf"
  | "zip"
  | "jpeg"
  | "png"
  | "webp"
  | "iso-media"
  | "quicktime"
  | "riff-avi"
  | "riff-wave"
  | "ebml"
  | "mpeg-audio"
  | "adts-aac"
  | "adif-aac"
  | "id3"
  | "ogg"
  | "text"
  | "unknown";

const startsWith = (
  bytes: Uint8Array,
  signature: readonly number[],
  offset = 0,
): boolean => {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
};

const ascii = (value: string): number[] =>
  Array.from(value, (character) => character.charCodeAt(0));

// QuickTime files may start with any of these top-level atoms.
const QUICKTIME_ATOMS = ["moov", "mdat", "wide", "free", "skip", "pnot"];

// Text files (csv, md) have no magic number. Accept any bytes without NUL and
// without control characters other than whitespace. The encoding is not
// checked: CSV exports in a legacy single-byte encoding were accepted before
// and stay accepted.
const looksLikeText = (bytes: Uint8Array): boolean => {
  if (bytes.length === 0) return false;
  for (const byte of bytes) {
    if (byte === 0) return false;
    // Control characters other than tab, line feed, form feed, carriage return
    // and escape (some terminal-exported Markdown carries colour codes).
    if (byte < 0x20 && ![0x09, 0x0a, 0x0c, 0x0d, 0x1b].includes(byte)) {
      return false;
    }
  }
  return true;
};

/** Names the container or format the leading bytes belong to. */
const sniffFileKind = (bytes: Uint8Array): SniffedFileKind => {
  if (startsWith(bytes, ascii("%PDF-"))) return "pdf";
  // Some PDF writers put a few bytes before the header; PDF readers accept
  // the header within the first 1024 bytes.
  {
    const window = bytes.subarray(0, Math.min(bytes.length, 1024));
    const header = ascii("%PDF-");
    for (let index = 1; index + header.length <= window.length; index += 1) {
      if (startsWith(window, header, index)) return "pdf";
    }
  }
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "png";
  }
  if (startsWith(bytes, ascii("RIFF"))) {
    if (startsWith(bytes, ascii("WEBP"), 8)) return "webp";
    if (startsWith(bytes, ascii("AVI "), 8)) return "riff-avi";
    if (startsWith(bytes, ascii("WAVE"), 8)) return "riff-wave";
    return "unknown";
  }
  if (startsWith(bytes, ascii("ftyp"), 4)) {
    return startsWith(bytes, ascii("qt  "), 8) ? "quicktime" : "iso-media";
  }
  if (QUICKTIME_ATOMS.some((atom) => startsWith(bytes, ascii(atom), 4))) {
    return "quicktime";
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "ebml";
  if (startsWith(bytes, ascii("OggS"))) return "ogg";
  if (startsWith(bytes, ascii("ID3"))) return "id3";
  if (startsWith(bytes, ascii("ADIF"))) return "adif-aac";
  if (bytes.length >= 2 && bytes[0] === 0xff) {
    const second = bytes[1] as number;
    // ADTS: 12-bit sync, layer bits 00.
    if ((second & 0xf6) === 0xf0) return "adts-aac";
    // MPEG audio frame sync: 11 bits set, layer bits not 00.
    if ((second & 0xe0) === 0xe0 && (second & 0x06) !== 0) {
      return "mpeg-audio";
    }
  }
  if (looksLikeText(bytes)) return "text";
  return "unknown";
};

/**
 * Which leading-byte kinds each supported extension may have. Keys are the
 * repo's upload allowlist (`ALL_SUPPORTED_EXTENSIONS` in `src/lib/constants`).
 */
const ALLOWED_KINDS_BY_EXTENSION: Readonly<
  Record<string, readonly SniffedFileKind[]>
> = {
  pdf: ["pdf"],
  docx: ["zip"],
  pptx: ["zip"],
  xlsx: ["zip"],
  xlsm: ["zip"],
  csv: ["text"],
  md: ["text"],
  jpg: ["jpeg"],
  jpeg: ["jpeg"],
  png: ["png"],
  webp: ["webp"],
  mp4: ["iso-media", "quicktime"],
  mov: ["quicktime", "iso-media"],
  avi: ["riff-avi"],
  mkv: ["ebml"],
  webm: ["ebml"],
  mp3: ["id3", "mpeg-audio"],
  wav: ["riff-wave"],
  ogg: ["ogg"],
  aac: ["adts-aac", "adif-aac", "id3"],
};

export const fileExtensionOf = (filename: string): string => {
  const dot = filename.lastIndexOf(".");
  return dot > 0
    ? filename
        .slice(dot + 1)
        .trim()
        .toLowerCase()
    : "";
};

/** True when the leading bytes fit the file's extension. */
const fileContentMatchesExtension = (
  extension: string,
  bytes: Uint8Array,
): boolean => {
  const normalized = extension.trim().toLowerCase().replace(/^\./, "");
  if (!isSupportedUploadExtension(normalized)) return false;
  const allowed = ALLOWED_KINDS_BY_EXTENSION[normalized];
  if (!allowed) return false;
  return allowed.includes(sniffFileKind(bytes));
};

// ---------------------------------------------------------------------------
// Stored object
// ---------------------------------------------------------------------------

type StoredUploadCheck =
  | { ok: true; sizeBytes: number; sniffedKind: SniffedFileKind }
  | {
      ok: false;
      reason:
        "missing" | "empty" | "size_mismatch" | "type_mismatch" | "unavailable";
    };

/**
 * Reads the stored object's size from storage metadata and its first bytes,
 * then checks the size against the intent (when given) and the bytes against
 * the file's extension.
 */
export const checkStoredUpload = async (params: {
  logicalBucket: LogicalBucket;
  storagePath: string;
  extension: string;
  expectedSizeBytes: number | null;
}): Promise<StoredUploadCheck> => {
  const head = await headObject({
    logicalBucket: params.logicalBucket,
    path: params.storagePath,
  });
  if (!head.ok) {
    return {
      ok: false,
      reason: head.status === 404 ? "missing" : "unavailable",
    };
  }
  const sizeBytes = head.contentLength;
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes)) {
    return { ok: false, reason: "unavailable" };
  }
  if (sizeBytes <= 0) return { ok: false, reason: "empty" };
  if (
    params.expectedSizeBytes !== null &&
    sizeBytes !== params.expectedSizeBytes
  ) {
    return { ok: false, reason: "size_mismatch" };
  }

  const sample = await downloadToBuffer({
    logicalBucket: params.logicalBucket,
    path: params.storagePath,
    range: `bytes=0-${Math.min(sizeBytes, UPLOAD_SNIFF_BYTES) - 1}`,
  });
  if (!sample.ok) {
    return {
      ok: false,
      reason: sample.status === 404 ? "missing" : "unavailable",
    };
  }
  const bytes = new Uint8Array(
    sample.buffer.buffer,
    sample.buffer.byteOffset,
    Math.min(sample.buffer.byteLength, UPLOAD_SNIFF_BYTES),
  );
  const sniffedKind = sniffFileKind(bytes);
  if (!fileContentMatchesExtension(params.extension, bytes)) {
    return { ok: false, reason: "type_mismatch" };
  }
  return { ok: true, sizeBytes, sniffedKind };
};

/** Best-effort removal of a refused upload. Logs, never throws. */
export const deleteRefusedUpload = async (params: {
  logicalBucket: LogicalBucket;
  storagePath: string;
}): Promise<void> => {
  try {
    const result = await deleteObject({
      logicalBucket: params.logicalBucket,
      path: params.storagePath,
    });
    if (!result.ok && result.status !== 404) {
      console.error("[upload-verification] failed to delete refused upload", {
        status: result.status,
      });
    }
  } catch (error) {
    console.error("[upload-verification] failed to delete refused upload", {
      error,
    });
  }
};
