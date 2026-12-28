/**
 * The fixed sentence for every job error code. A job row stores only
 * `last_error_code`; the raw error goes to the server log and nowhere else.
 * Readers (the dead list, a ZIP requester's status panel) get the sentence
 * for the code, never the error.
 */

/** Codes the job runner itself writes. */
const JOB_RUNNER_ERROR_CODES = [
  "handler_missing",
  "handler_crashed",
  "invalid_payload",
  "step_timed_out",
  "lease_expired",
] as const;

/** Codes a conversion job writes: the engine's codes plus one of its own. */
const CONVERSION_JOB_ERROR_CODES = [
  "invalid_input",
  "unsupported_format",
  "unsupported_feature",
  "missing_glyph",
  "missing_asset",
  "password_protected",
  "malformed_container",
  "resource_limit",
  "invalid_output",
  "internal_error",
  "deadline_exceeded",
  "queue_busy",
  "worker_boot_failed",
  "engine_unavailable",
  "trap",
  "protocol_error",
  "document_busy",
] as const;

/** Codes for jobs that read and package room files (room ZIP, task 16). */
const FILE_JOB_ERROR_CODES = [
  "source_missing",
  "watermark_failed",
  "access_revoked",
  "limit_exceeded",
  "storage_unavailable",
] as const;

/** Codes for the clean-up after a deleted workspace. */
const WORKSPACE_CLEANUP_ERROR_CODES = [
  "workspace_exists",
  "files_left",
  "addon_not_told",
] as const;

export const SAFE_JOB_ERROR_CODES = [
  ...JOB_RUNNER_ERROR_CODES,
  ...CONVERSION_JOB_ERROR_CODES,
  ...FILE_JOB_ERROR_CODES,
  ...WORKSPACE_CLEANUP_ERROR_CODES,
] as const;

export type SafeJobErrorCode = (typeof SAFE_JOB_ERROR_CODES)[number];

/** The sentence for a code nobody registered. */
const UNKNOWN_JOB_FAILURE_REASON =
  "The job failed for a reason that has no description.";

const SAFE_REASONS: Readonly<Record<SafeJobErrorCode, string>> = Object.freeze({
  handler_missing: "No handler for this job type is installed.",
  handler_crashed: "The job stopped because of an unexpected error.",
  invalid_payload: "The job's saved input is not valid.",
  step_timed_out: "A step of the job took longer than its time limit.",
  lease_expired: "The worker running the job stopped before it finished.",
  invalid_input: "The file looks damaged, or isn't the type its name says.",
  unsupported_format: "The file type can't be previewed.",
  unsupported_feature: "The file uses something that can't be drawn yet.",
  missing_glyph: "The file uses characters no available font can show.",
  missing_asset: "Part of the file, such as a picture, is missing.",
  password_protected: "The file is password-protected.",
  malformed_container: "The file is damaged.",
  resource_limit: "The file is too large or complex to process.",
  invalid_output: "The result came out wrong, so it was not kept.",
  internal_error: "The document processor had a problem.",
  deadline_exceeded: "Processing took too long.",
  queue_busy: "The document processor was busy.",
  worker_boot_failed: "The document processor could not start.",
  engine_unavailable: "The document processor was unavailable.",
  trap: "The document processor stopped unexpectedly.",
  protocol_error: "The document processor gave an unreadable answer.",
  document_busy: "Another conversion of the document was still running.",
  source_missing: "A file the job needs no longer exists.",
  watermark_failed: "A required watermark could not be applied.",
  access_revoked: "The person who asked no longer has access.",
  limit_exceeded: "The request is over the size limit.",
  storage_unavailable: "File storage was unavailable.",
  workspace_exists: "The workspace still exists, so its files were kept.",
  files_left: "Some files of a deleted workspace could not be removed yet.",
  addon_not_told: "The add-on has not confirmed the deletion yet.",
});

const KNOWN_CODES: ReadonlySet<string> = new Set(SAFE_JOB_ERROR_CODES);

const isSafeJobErrorCode = (code: string): code is SafeJobErrorCode =>
  KNOWN_CODES.has(code);

/** One fixed sentence for a stored error code. Never echoes the code. */
export const safeReasonFor = (code: string | null | undefined): string =>
  typeof code === "string" && isSafeJobErrorCode(code)
    ? SAFE_REASONS[code]
    : UNKNOWN_JOB_FAILURE_REASON;

/**
 * The viewer-facing reason key for a code. The keys match
 * `PUBLIC_JOB_FAILURE_REASONS` in `src/modules/public-links/i18n.ts`, where
 * each has a translated sentence; anything else reads as `generic`.
 */
export type ViewerJobFailureReason =
  | "generic"
  | "sourceMissing"
  | "watermarkFailed"
  | "accessRevoked"
  | "limitExceeded"
  | "timedOut";

export const viewerReasonFor = (
  code: string | null | undefined,
): ViewerJobFailureReason => {
  switch (code) {
    case "source_missing":
      return "sourceMissing";
    case "watermark_failed":
      return "watermarkFailed";
    case "access_revoked":
      return "accessRevoked";
    case "limit_exceeded":
      return "limitExceeded";
    case "step_timed_out":
    case "deadline_exceeded":
      return "timedOut";
    default:
      return "generic";
  }
};
