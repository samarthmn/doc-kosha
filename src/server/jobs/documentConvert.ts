import { createHash } from "node:crypto";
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
 * The document claim id for one attempt of this job: a UUID fixed by the job
 * and the attempt number, so `onDead` can tell a claim this job took from
 * another worker's.
 */
const jobAttemptClaimId = (jobId: string, attempt: number): string => {
  const hex = createHash("sha256")
    .update(`${DOCUMENT_CONVERT_JOB_TYPE}:${jobId}:${attempt}`)
    .digest("hex");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(
    16,
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
};

/**
 * True when `claimId` was taken by an attempt of this job whose worker is no
 * longer running it. On `lease_expired` every attempt so far stopped (the
 * current claim of the job runs no step). On the other dead paths the current
 * attempt's worker returned or may still be running, so only the earlier
 * attempts count.
 */
const isOwnStoppedClaim = (
  job: { id: string; attempts: number },
  code: string,
  claimId: string | null,
): boolean => {
  if (!claimId) return false;
  const lastStopped =
    code === "lease_expired" ? job.attempts : job.attempts - 1;
  for (let attempt = 1; attempt <= lastStopped; attempt += 1) {
    if (jobAttemptClaimId(job.id, attempt) === claimId) return true;
  }
  return false;
};

const asEngineCode = (code: string | null | undefined): EngineErrorCode => {
  const parsed = engineErrorCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : "internal_error";
};

/**
 * Hands a claim whose worker stopped (older than the processing lease) back
 * to `pending`, guarded on the exact claim, so the attempt can claim it.
 */
const releaseStaleClaim = async (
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

  async runStep({ job, payload, deadlineAt }) {
    const before = await readDocumentState(payload);
    const settledBefore = settledOutcome(before, payload);
    if (settledBefore || !before)
      return settledBefore ?? done("document_missing");

    if (before.conversionStatus === "in_progress") {
      if (!isProcessingClaimStale(before.updatedAt)) {
        return { kind: "retry", code: "document_busy" };
      }
      await releaseStaleClaim(payload, before);
    } else if (before.conversionStatus !== "pending") {
      // `failed` here was decided by another path (a persistent failure of a
      // later attempt); a retry would only repeat it.
      return done("settled_elsewhere");
    }

    const attempt = await runConversionRetryAttempt(
      { documentId: payload.documentId, workspaceId: payload.workspaceId },
      { deadlineAt, claimId: jobAttemptClaimId(job.id, job.attempts) },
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
