import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS,
  DOCUMENT_PROCESSING_OPERATION_TIMEOUT_MS,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { isProcessingClaimStale } from "@/server/documentProcessingCoordination";
import {
  DOCUMENT_CONVERT_JOB_TYPE,
  runConversionRetryAttempt,
} from "@/server/documentProcessingQueue";
import {
  engineErrorCodeSchema,
  type EngineErrorCode,
} from "@/server/engineErrors";
import type { JobHandler, JobStepResult } from "@/server/jobs/types";

/**
 * `document.convert`: retries a conversion that failed for a transient reason.
 *
 * The job is pinned to the `storage_path` the document had when the attempt
 * failed. If the document now has another path (a newer version), was
 * deleted, or has already been converted, the job finishes without writing
 * anything, so a replay can neither overwrite a newer version nor make a
 * second result. Each attempt goes through the same claim-guarded runner as
 * every other conversion.
 */

const payloadSchema = z.object({
  documentId: z.string().min(1).max(64),
  workspaceId: z.string().min(1).max(64),
  storagePath: z.string().min(1),
});

type DocumentConvertPayload = z.infer<typeof payloadSchema>;

type DocumentConvertOutcome =
  "converted" | "superseded" | "document_missing" | "settled_elsewhere";

type DocumentConvertProgress = { outcome: DocumentConvertOutcome };

type DocumentState = {
  storagePath: string;
  conversionStatus: string;
  claimId: string | null;
  fallbackReason: string | null;
  updatedAt: string;
};

const readDocumentState = async (
  payload: DocumentConvertPayload,
): Promise<DocumentState | null> => {
  const supabase = createSupabaseServiceClient();
  const { data } = await supabase
    .from("documents")
    .select(
      "storage_path, conversion_status, conversion_claim_id, conversion_fallback_reason, updated_at",
    )
    .eq("id", payload.documentId)
    .eq("workspace_id", payload.workspaceId)
    .maybeSingle()
    .throwOnError();
  if (!data) return null;
  return {
    storagePath: data.storage_path,
    conversionStatus: data.conversion_status,
    claimId: data.conversion_claim_id,
    fallbackReason: data.conversion_fallback_reason,
    updatedAt: data.updated_at,
  };
};

const done = (
  outcome: DocumentConvertOutcome,
): JobStepResult<DocumentConvertProgress> => ({
  kind: "done",
  progress: { outcome },
});

/** A finished state the job must leave alone, or null when work remains. */
const settledOutcome = (
  state: DocumentState | null,
  payload: DocumentConvertPayload,
): JobStepResult<DocumentConvertProgress> | null => {
  if (!state) return done("document_missing");
  if (state.storagePath !== payload.storagePath) return done("superseded");
  if (state.conversionStatus === "completed") return done("converted");
  return null;
};

/**
 * Document claim ids of this job's attempts: UUID-shaped, the first half a
 * tag fixed by the job and the attempt number (the first half of the round 3
 * id, version nibble 5), the second half random. The tag lets `onDead` tell
 * a claim this job took from another worker's (a random UUID matches a tag
 * with odds of 1 in 2^60). The random half keeps every claim id unique, also
 * when a finished job is restarted under the same key and counts its
 * attempts from 1 again: the claim id names the converted PDF's object and
 * its artifact registration, so it must never repeat.
 */
const jobAttemptClaimTag = (jobId: string, attempt: number): string => {
  const hex = createHash("sha256")
    .update(`${DOCUMENT_CONVERT_JOB_TYPE}:${jobId}:${attempt}`)
    .digest("hex");
  return `${hex.slice(0, 12)}5${hex.slice(13, 16)}`;
};

const newJobAttemptClaimId = (jobId: string, attempt: number): string => {
  const tag = jobAttemptClaimTag(jobId, attempt);
  const random = randomBytes(8);
  // RFC 9562 variant in the high bits of the second half.
  random[0] = ((random[0] ?? 0) & 0x3f) | 0x80;
  const rest = random.toString("hex");
  return [
    tag.slice(0, 8),
    tag.slice(8, 12),
    tag.slice(12, 16),
    rest.slice(0, 4),
    rest.slice(4, 16),
  ].join("-");
};

/** The tag half of a claim id (its first 16 hex digits), or null. */
const claimTagOf = (claimId: string): string | null => {
  const hex = claimId.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex.slice(0, 16) : null;
};

/**
 * True when `claimId` was taken by an attempt of this job whose worker is no
 * longer running it. On `step_timed_out` the current attempt's worker may
 * still be running, so only the earlier attempts count. On every other dead
 * path the current attempt's worker has returned (`lease_expired`: the
 * current claim of the job runs no step), so every attempt so far counts. A
 * claim left by an earlier run of a restarted job carries the same tags; that
 * run has finished, so its worker stopped too.
 */
const isOwnStoppedClaim = (
  job: { id: string; attempts: number },
  code: string,
  claimId: string | null,
): boolean => {
  const tag = claimId ? claimTagOf(claimId) : null;
  if (!tag) return false;
  const lastStopped =
    code === "step_timed_out" ? job.attempts - 1 : job.attempts;
  for (let attempt = 1; attempt <= lastStopped; attempt += 1) {
    if (jobAttemptClaimTag(job.id, attempt) === tag) {
      return true;
    }
  }
  return false;
};

const asEngineCode = (code: string | null | undefined): EngineErrorCode => {
  const parsed = engineErrorCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : "internal_error";
};

/**
 * Hands a claim whose worker stopped back to `pending`, guarded on the exact
 * claim, so an attempt can claim it: a claim older than the processing
 * lease, or this attempt's own claim when the attempt returned without
 * recording its outcome.
 */
const releaseStoppedClaim = async (
  payload: DocumentConvertPayload,
  state: DocumentState,
): Promise<void> => {
  const supabase = createSupabaseServiceClient();
  const update = supabase
    .from("documents")
    .update({
      conversion_status: "pending",
      conversion_claim_id: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", payload.documentId)
    .eq("workspace_id", payload.workspaceId)
    .eq("storage_path", payload.storagePath)
    .eq("conversion_status", "in_progress")
    .eq("updated_at", state.updatedAt);
  await (
    state.claimId
      ? update.eq("conversion_claim_id", state.claimId)
      : update.is("conversion_claim_id", null)
  ).throwOnError();
};

export const documentConvertJobHandler: JobHandler<
  DocumentConvertPayload,
  DocumentConvertProgress
> = {
  type: DOCUMENT_CONVERT_JOB_TYPE,
  payloadSchema,
  // One attempt is one whole conversion; it cannot be split into steps.
  stepTimeoutMs: DOCUMENT_PROCESSING_OPERATION_TIMEOUT_MS,
  maxAttempts: BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS,

  async runStep({ job, payload, deadlineAt, signal }) {
    const before = await readDocumentState(payload);
    const settledBefore = settledOutcome(before, payload);
    if (settledBefore || !before)
      return settledBefore ?? done("document_missing");

    if (before.conversionStatus === "in_progress") {
      if (!isProcessingClaimStale(before.updatedAt)) {
        return { kind: "retry", code: "document_busy" };
      }
      await releaseStoppedClaim(payload, before);
    } else if (before.conversionStatus !== "pending") {
      // `failed` here was decided by another path (a persistent failure of a
      // later attempt); a retry would only repeat it.
      return done("settled_elsewhere");
    }

    const claimId = newJobAttemptClaimId(job.id, job.attempts);
    const attempt = await runConversionRetryAttempt(
      { documentId: payload.documentId, workspaceId: payload.workspaceId },
      { deadlineAt, storagePath: payload.storagePath, claimId, signal },
    );

    const after = await readDocumentState(payload);
    const settledAfter = settledOutcome(after, payload);
    if (settledAfter || !after) return settledAfter ?? done("document_missing");

    switch (after.conversionStatus) {
      case "failed":
        // Persistent: the runner already wrote the final reason.
        return {
          kind: "fail",
          code: asEngineCode(after.fallbackReason ?? attempt.code),
        };
      case "pending":
        return {
          kind: "retry",
          code: asEngineCode(attempt.code ?? after.fallbackReason),
        };
      default:
        if (after.claimId === claimId) {
          // The attempt returned, but the write that records its outcome
          // failed, so the document is still held by this attempt's claim.
          // Hand it back: the next attempt converts again, and after the
          // last one the dead hook records the failure.
          await releaseStoppedClaim(payload, after);
          return { kind: "retry", code: asEngineCode(attempt.code) };
        }
        // Another worker claimed the document meanwhile.
        return { kind: "retry", code: "document_busy" };
    }
  },

  async onDead({ job, payload, code }) {
    if (!payload) return;
    // Retries are over: record the final reason where the document screens
    // read it. Only a document still waiting on this version is touched:
    // `pending` and unclaimed, or `in_progress` under a claim whose worker
    // stopped, guarded on that exact claim. A claim stopped when it is older
    // than the processing lease, or when an attempt of this job took it and
    // that attempt's worker no longer runs it (the job lease can run out
    // before the document lease). Any other live claim is left to its
    // worker, which settles it.
    const state = await readDocumentState(payload);
    if (!state || state.storagePath !== payload.storagePath) return;
    const waiting =
      state.conversionStatus === "pending" && state.claimId == null;
    const stoppedClaim =
      state.conversionStatus === "in_progress" &&
      (isProcessingClaimStale(state.updatedAt) ||
        isOwnStoppedClaim(job, code, state.claimId));
    if (!waiting && !stoppedClaim) return;

    const supabase = createSupabaseServiceClient();
    const update = supabase
      .from("documents")
      .update({
        conversion_status: "failed",
        conversion_claim_id: null,
        conversion_fallback_reason: asEngineCode(code),
        updated_at: new Date().toISOString(),
      })
      .eq("id", payload.documentId)
      .eq("workspace_id", payload.workspaceId)
      .eq("storage_path", payload.storagePath)
      .eq("conversion_status", state.conversionStatus)
      .eq("updated_at", state.updatedAt);
    await (
      state.claimId
        ? update.eq("conversion_claim_id", state.claimId)
        : update.is("conversion_claim_id", null)
    ).throwOnError();
  },
};
