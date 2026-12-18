import "server-only";

import { safeReasonFor, viewerReasonFor } from "@/server/jobs/safeReasons";
import type { JobStatusView } from "@/server/jobs/types";
import type { RoomZipRecord } from "@/server/jobs/roomZipRecords";
import type { RoomZipJobView } from "@/modules/room-zip/types";

/** Codes after which asking again cannot help. */
const UNRECOVERABLE_CODES: ReadonlySet<string> = new Set([
  "access_revoked",
  "limit_exceeded",
]);

const readProgress = (
  progress: unknown,
): { done: number; total: number } | null => {
  if (!progress || typeof progress !== "object") return null;
  const { done, total } = progress as { done?: unknown; total?: unknown };
  return typeof done === "number" && typeof total === "number"
    ? { done: Math.max(0, done), total: Math.max(0, total) }
    : null;
};

/**
 * The requester's view of one archive: the job's state and progress, the
 * archive record, and for a failure only the safe reason for the stored
 * code. No payload, email, storage key or raw error.
 */
export const roomZipJobView = (params: {
  record: RoomZipRecord;
  job: JobStatusView | null;
  now: Date;
  audience: "member" | "viewer";
}): RoomZipJobView => {
  const { record, job, now } = params;
  const progress = readProgress(job?.progress);
  const total = progress?.total || record.total_files || 0;
  const base = {
    jobId: record.job_id,
    scope: record.scope,
    folderId: record.folder_id,
    done: Math.min(progress?.done ?? 0, total),
    total,
    reason: null,
    safeReason: null,
    recoverable: true,
    expiresAt: null,
    sizeBytes: null,
    fileName: null,
  } satisfies Omit<RoomZipJobView, "state">;

  const failed = (code: string | null): RoomZipJobView => ({
    ...base,
    state: "failed",
    reason: viewerReasonFor(code),
    safeReason: params.audience === "member" ? safeReasonFor(code) : null,
    recoverable: !(code && UNRECOVERABLE_CODES.has(code)),
  });

  if (!job) return failed(null);
  if (job.status === "dead") return failed(job.lastErrorCode);
  if (record.status === "failed") return failed(job.lastErrorCode);

  if (job.status === "succeeded") {
    const expiresAt = record.expires_at ? new Date(record.expires_at) : null;
    if (record.status === "expired" || (expiresAt && expiresAt <= now)) {
      return { ...base, state: "expired", done: total };
    }
    if (record.status === "ready" && record.storage_key) {
      return {
        ...base,
        state: "ready",
        done: record.file_count ?? total,
        total: record.file_count ?? total,
        expiresAt: record.expires_at,
        sizeBytes: record.size_bytes,
        fileName: record.archive_name,
      };
    }
    return failed(null);
  }

  // Queued, running, or waiting to retry: still being prepared.
  return { ...base, state: "preparing" };
};
