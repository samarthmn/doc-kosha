import type { PublicJobFailureReason } from "@/modules/public-links/i18n";

/**
 * Shapes shared by the background room ZIP routes and screens (Sprint 3,
 * task 16). Safe for the browser: no server imports.
 */

/** The `code` of the direct ZIP routes' 413 answer (over 100 files or 500 MiB). */
export const DIRECT_ZIP_TOO_LARGE_CODE = "ZIP_TOO_LARGE";

/**
 * Sent with the direct ZIP's 413 answer: whether the same selection can be
 * prepared as one background ZIP.
 * - `available`: yes.
 * - `unavailable`: background jobs are switched off.
 * - `ip_watermark`: the link's required watermark includes the viewer's IP
 *   address, which is never stored, so it can't be prepared later.
 * - `too_many_files`: the selection has more files than one background ZIP
 *   may hold (`maxFiles` in the same answer).
 */
export type BackgroundZipAvailability =
  "available" | "unavailable" | "ip_watermark" | "too_many_files";

/** Codes the request route answers with when it refuses a background ZIP. */
export const ROOM_ZIP_REFUSAL_CODES = {
  tooManyFiles: "ROOM_ZIP_TOO_MANY_FILES",
  tooManyBytes: "ROOM_ZIP_TOO_MANY_BYTES",
  ipWatermark: "ROOM_ZIP_IP_WATERMARK",
  backgroundUnavailable: "ROOM_ZIP_BACKGROUND_UNAVAILABLE",
  noDocuments: "ROOM_ZIP_NO_DOCUMENTS",
  notFound: "ROOM_ZIP_NOT_FOUND",
  notReady: "ROOM_ZIP_NOT_READY",
  expired: "ROOM_ZIP_EXPIRED",
  /**
   * A ready archive no longer matches the requester's access (files they may
   * take, the required watermark): it is not handed out; ask for a new one.
   */
  outOfDate: "ROOM_ZIP_OUT_OF_DATE",
} as const;

export type RoomZipRefusalCode =
  (typeof ROOM_ZIP_REFUSAL_CODES)[keyof typeof ROOM_ZIP_REFUSAL_CODES];

export type RoomZipScope = "room" | "folder";

export type RoomZipJobState = "preparing" | "ready" | "failed" | "expired";

/** A background room ZIP as its requester sees it. */
export type RoomZipJobView = {
  jobId: string;
  state: RoomZipJobState;
  scope: RoomZipScope;
  folderId: string | null;
  /** Files written so far. */
  done: number;
  /** Files the archive will hold (0 until the job has listed them). */
  total: number;
  /** Set when `state` is `failed`: the translated reason's key. */
  reason: PublicJobFailureReason | null;
  /**
   * Set for members when `state` is `failed`: the fixed English sentence for
   * the error code (`safeReasonFor`). Never the raw error.
   */
  safeReason: string | null;
  /** Whether asking again may work (false after lost access or a limit). */
  recoverable: boolean;
  /** When a ready archive is deleted. */
  expiresAt: string | null;
  sizeBytes: number | null;
  fileName: string | null;
};

/** Body of the request and status routes' success answer. */
export type RoomZipJobResponse = { job: RoomZipJobView | null };

/** Body of the file route's success answer. */
export type RoomZipFileResponse = { url: string; fileName: string };
