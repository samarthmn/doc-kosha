import { createHash, randomUUID } from "node:crypto";
import {
  BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS,
  BACKGROUND_JOB_RETRY_BASE_MS,
  DOCUMENT_PROCESSING_OPERATION_TIMEOUT_MS,
} from "@/lib/constants";
import { isTransientConversionFailureCode } from "@/lib/conversionFailure";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { isFreePlan } from "@/modules/billing/server/planGuards";
import { convertToPdfDirect } from "@/server/conversionService";
import { documentProcessingProvider } from "@/server/documentProcessing/provider";
import { createDocumentProcessingScheduler } from "@/server/documentProcessingCoordination";
import type { SchedulerAdmission } from "@/server/documentProcessingCoordination";
import {
  createDocumentProcessingRunner,
  type DocumentProcessingDependencies,
  type DocumentProcessingDocument,
  type DocumentProcessingJob,
  type DocumentProcessingOptions,
} from "@/server/documentProcessingRunner";
import {
  buildCoreClaimUpdate,
  buildCoreFailureUpdateWithReason,
  buildProcessingFailureTelemetryClear,
  buildProcessingSuccessTelemetryUpdate,
} from "@/server/documentProcessingUpdates";
import {
  engineFailureSchema,
  type EngineErrorCode,
  type EngineFailure,
} from "@/server/engineErrors";
import { enqueueJob } from "@/server/jobs/enqueue";
import {
  parseDocumentArtifactCandidate,
  parseDocumentArtifactCandidateRows,
} from "@/server/documentArtifactCandidate";
import {
  deleteObject,
  downloadToBufferBounded,
  putBuffer,
} from "@/server/storage";

export type { DocumentProcessingJob } from "@/server/documentProcessingRunner";

// --- Automatic conversion retries (Sprint 3, task 10) ----------------------
// A transient engine failure (busy, timed out, engine down) no longer ends the
// conversion. With `BACKGROUND_JOBS=on` it enqueues a `document.convert` job
// pinned to the document's current `storage_path` and leaves the document in
// `pending`, which every screen shows as converting. The job retries with
// back-off; when retries run out it writes the final code to
// `conversion_fallback_reason` and marks the document failed. A persistent
// failure is final at once, as before. With the switch off nothing changes.

export const DOCUMENT_CONVERT_JOB_TYPE = "document.convert";

/** One retry series per document version. */
const conversionRetryIdempotencyKey = (
  documentId: string,
  storagePath: string,
): string =>
  `${documentId}:${createHash("sha256").update(storagePath).digest("hex")}`;

/**
 * A conversion attempt the `document.convert` job is running right now.
 * `storagePath` is the file version the job was made for: the run speaks for
 * the job only while the document still has that version, so a replacement
 * version gets neither the job's claim id nor its retry (it is retried on
 * its own). `claimId` is the claim id the job chose for this attempt; the
 * attempt's claim takes it once, so the job can later recognise a claim it
 * took itself. A run whose job step gave up (ran past its time) is removed,
 * so a late transient failure schedules a retry of its own.
 */
type ConversionJobRun = {
  code: EngineErrorCode | null;
  claimId: string | null;
  storagePath: string;
};
const conversionJobRuns = new Map<string, ConversionJobRun>();
const conversionRunKey = (job: DocumentProcessingJob): string =>
  `${job.workspaceId}:${job.documentId}`;

/** The job's running attempt for this version of the document, if any. */
const jobRunFor = (
  job: DocumentProcessingJob,
  storagePath: string,
): ConversionJobRun | undefined => {
  const run = conversionJobRuns.get(conversionRunKey(job));
  return run && run.storagePath === storagePath ? run : undefined;
};

/** The job attempt's own claim id for this version, handed out once. */
const takeJobClaimId = (
  job: DocumentProcessingJob,
  storagePath: string,
): string | null => {
  const run = jobRunFor(job, storagePath);
  if (!run?.claimId) return null;
  const claimId = run.claimId;
  run.claimId = null;
  return claimId;
};

/**
 * Enqueues (or finds) the retry job for this document version. Returns true
 * when a retry is queued or running, false when none could be scheduled
 * (switch off or the job store failed); the caller then records the failure
 * as final, as before.
 */
const scheduleConversionRetry = async (input: {
  documentId: string;
  workspaceId: string;
  storagePath: string;
  code: EngineErrorCode;
}): Promise<boolean> => {
  if (!backgroundJobsEnabled()) return false;
  try {
    const job = await enqueueJob({
      type: DOCUMENT_CONVERT_JOB_TYPE,
      workspaceId: input.workspaceId,
      payload: {
        documentId: input.documentId,
        workspaceId: input.workspaceId,
        storagePath: input.storagePath,
      },
      actor: { type: "system", ref: "document-processing" },
      idempotencyKey: conversionRetryIdempotencyKey(
        input.documentId,
        input.storagePath,
      ),
      maxAttempts: BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS,
      runAfter: new Date(Date.now() + BACKGROUND_JOB_RETRY_BASE_MS),
      restartFinished: true,
    });
    const active =
      job.status === "queued" ||
      job.status === "running" ||
      job.status === "failed";
    if (active) {
      console.info("[processing] conversion retry scheduled", {
        documentId: input.documentId,
        workspaceId: input.workspaceId,
        jobId: job.id,
        code: input.code,
      });
    }
    return active;
  } catch (error) {
    console.error("[processing] failed to schedule conversion retry", {
      documentId: input.documentId,
      workspaceId: input.workspaceId,
      code: input.code,
      error,
    });
    return false;
  }
};

/**
 * Runs one conversion attempt for the `document.convert` job through the
 * shared scheduler. A transient failure leaves the document `pending` (the
 * job decides whether to retry); a persistent one marks it failed. Returns
 * the engine code the attempt recorded, or null when it recorded none.
 */
export const runConversionRetryAttempt = async (
  job: DocumentProcessingJob,
  options: {
    deadlineAt: number;
    /** The file version the job was made for. */
    storagePath: string;
    claimId?: string;
    /** Aborted when the job step gives up waiting for this attempt. */
    signal?: AbortSignal;
  },
): Promise<{ code: EngineErrorCode | null }> => {
  const key = conversionRunKey(job);
  const run: ConversionJobRun = {
    code: null,
    claimId: options.claimId ?? null,
    storagePath: options.storagePath,
  };
  conversionJobRuns.set(key, run);
  const detach = () => {
    if (conversionJobRuns.get(key) === run) conversionJobRuns.delete(key);
  };
  options.signal?.addEventListener("abort", detach, { once: true });
  try {
    await processDocumentProcessingJob(
      { documentId: job.documentId, workspaceId: job.workspaceId },
      { deadlineAt: options.deadlineAt },
    );
    return { code: run.code };
  } catch (error) {
    const failure = engineFailureSchema.safeParse(error);
    console.error("[processing] conversion retry attempt failed", {
      documentId: job.documentId,
      workspaceId: job.workspaceId,
      error,
    });
    return {
      code: run.code ?? (failure.success ? failure.data.code : null),
    };
  } finally {
    options.signal?.removeEventListener("abort", detach);
    detach();
  }
};

/**
 * True when the document waits for an automatic retry: `pending`, unclaimed,
 * with background jobs on. The convert route uses it after a refused
 * admission.
 */
export const isConversionRetryPending = async (
  job: DocumentProcessingJob,
): Promise<boolean> => {
  if (!backgroundJobsEnabled()) return false;
  const supabase = createSupabaseServiceClient();
  const { data } = await supabase
    .from("documents")
    .select("conversion_status, conversion_claim_id")
    .eq("id", job.documentId)
    .eq("workspace_id", job.workspaceId)
    .maybeSingle()
    .throwOnError();
  return Boolean(
    data &&
    data.conversion_status === "pending" &&
    data.conversion_claim_id == null,
  );
};

const createRunnerDependencies = (
  runJob: DocumentProcessingJob,
): DocumentProcessingDependencies => {
  const supabase = createSupabaseServiceClient();

  return {
    readDocument: async (job) => {
      const { data } = await supabase
        .from("documents")
        .select(
          "id, workspace_id, storage_path, converted_storage_path, conversion_status, conversion_claim_id, file_type, data_room_id, updated_at",
        )
        .eq("id", job.documentId)
        .eq("workspace_id", job.workspaceId)
        .maybeSingle()
        .throwOnError();
      if (!data) return null;

      return {
        id: data.id,
        workspaceId: data.workspace_id,
        storagePath: data.storage_path,
        convertedStoragePath: data.converted_storage_path,
        conversionStatus: data.conversion_status,
        fileType: data.file_type,
        dataRoomId: data.data_room_id,
        claimId: data.conversion_claim_id,
        updatedAt: data.updated_at,
      } satisfies DocumentProcessingDocument;
    },
    claimDocument: async ({ document, claimId, updatedAt }) => {
      const claimBase = supabase
        .from("documents")
        .update(buildCoreClaimUpdate(claimId, updatedAt))
        .eq("id", document.id)
        .eq("workspace_id", document.workspaceId)
        .eq("storage_path", document.storagePath)
        .eq("conversion_status", document.conversionStatus)
        .eq("updated_at", document.updatedAt);
      const guardedClaim = document.claimId
        ? claimBase.eq("conversion_claim_id", document.claimId)
        : claimBase.is("conversion_claim_id", null);
      const { data } = await guardedClaim.select("id").throwOnError();
      return Boolean(data && data.length > 0);
    },
    readAttemptState: async (job) => {
      const { data } = await supabase
        .from("documents")
        .select(
          "storage_path, converted_storage_path, conversion_status, conversion_claim_id",
        )
        .eq("id", job.documentId)
        .eq("workspace_id", job.workspaceId)
        .maybeSingle()
        .throwOnError();
      return data
        ? {
            storagePath: data.storage_path,
            convertedStoragePath: data.converted_storage_path,
            conversionStatus: data.conversion_status,
            claimId: data.conversion_claim_id,
          }
        : null;
    },
    markFailed: async ({ document, claimId, failureCode, updatedAt }) => {
      const jobRun = jobRunFor(
        { documentId: document.id, workspaceId: document.workspaceId },
        document.storagePath,
      );
      if (jobRun) jobRun.code = failureCode;

      // Transient: keep the document converting while a retry is queued.
      if (
        isTransientConversionFailureCode(failureCode) &&
        (jobRun !== undefined ||
          (await scheduleConversionRetry({
            documentId: document.id,
            workspaceId: document.workspaceId,
            storagePath: document.storagePath,
            code: failureCode,
          })))
      ) {
        const { data } = await supabase
          .from("documents")
          .update(buildRetryPendingUpdate(failureCode, updatedAt))
          .eq("id", document.id)
          .eq("workspace_id", document.workspaceId)
          .eq("storage_path", document.storagePath)
          .eq("conversion_status", "in_progress")
          .eq("conversion_claim_id", claimId)
          .select("id")
          .throwOnError();
        return Boolean(data && data.length > 0);
      }

      const { data } = await supabase
        .from("documents")
        .update(buildCoreFailureUpdateWithReason(failureCode, updatedAt))
        .eq("id", document.id)
        .eq("workspace_id", document.workspaceId)
        .eq("storage_path", document.storagePath)
        .eq("conversion_status", "in_progress")
        .eq("conversion_claim_id", claimId)
        .select("id")
        .throwOnError();
      return Boolean(data && data.length > 0);
    },
    clearFailureTelemetry: async ({ document, convertedStoragePath }) => {
      await supabase
        .from("documents")
        .update(buildProcessingFailureTelemetryClear())
        .eq("id", document.id)
        .eq("workspace_id", document.workspaceId)
        .eq("storage_path", document.storagePath)
        .eq("converted_storage_path", convertedStoragePath)
        .eq("conversion_status", "completed")
        .is("conversion_claim_id", null)
        .throwOnError();
    },
    completeWithoutConversion: async ({
      document,
      claimId,
      pageCount,
      failureCode,
      updatedAt,
    }) => {
      await supabase
        .from("documents")
        .update({
          conversion_status: "completed",
          conversion_claim_id: null,
          conversion_fallback_reason: failureCode ?? null,
          num_pages: pageCount,
          updated_at: updatedAt,
        })
        .eq("id", document.id)
        .eq("workspace_id", document.workspaceId)
        .eq("storage_path", document.storagePath)
        .eq("conversion_claim_id", claimId)
        .throwOnError();
    },
    writeTelemetry: async ({ document, claimId, engine, durationMs }) => {
      await supabase
        .from("documents")
        .update(buildProcessingSuccessTelemetryUpdate({ engine, durationMs }))
        .eq("id", document.id)
        .eq("workspace_id", document.workspaceId)
        .eq("storage_path", document.storagePath)
        .eq("conversion_status", "in_progress")
        .eq("conversion_claim_id", claimId)
        .throwOnError();
    },
    listCleanupRequiredArtifactCandidates: async (job) => {
      const { data } = await supabase
        .from("document_artifact_candidates")
        .select("*")
        .eq("workspace_id", job.workspaceId)
        .eq("document_id", job.documentId)
        .eq("artifact_kind", "conversion")
        .eq("phase", "cleanup_required")
        .order("updated_at", { ascending: true })
        .throwOnError();
      return parseDocumentArtifactCandidateRows(data ?? []);
    },
    registerArtifactCandidate: async ({
      candidateToken,
      producerToken,
      document,
      logicalBucket,
      path,
    }) => {
      const { data } = await supabase
        .rpc("register_document_artifact_candidate", {
          p_candidate_token: candidateToken,
          p_workspace_id: document.workspaceId,
          p_document_id: document.id,
          p_artifact_kind: "conversion",
          p_producer_token: producerToken,
          p_logical_bucket: logicalBucket,
          p_storage_path: path,
          p_source_storage_path: document.storagePath,
        })
        .throwOnError();
      return parseDocumentArtifactCandidate(data);
    },
    beginArtifactUpload: async (candidateToken) => {
      const { data } = await supabase
        .rpc("begin_document_artifact_upload", {
          p_candidate_token: candidateToken,
        })
        .throwOnError();
      return parseDocumentArtifactCandidate(data);
    },
    finishArtifactUpload: async (candidateToken) => {
      const { data } = await supabase
        .rpc("finish_document_artifact_upload", {
          p_candidate_token: candidateToken,
        })
        .throwOnError();
      return parseDocumentArtifactCandidate(data);
    },
    readArtifactCandidate: async (candidateToken) => {
      const { data } = await supabase
        .rpc("get_document_artifact_candidate", {
          p_candidate_token: candidateToken,
        })
        .throwOnError();
      return data == null ? null : parseDocumentArtifactCandidate(data);
    },
    publishDocumentCandidate: async ({
      candidateToken,
      pageCount,
      updatedAt,
    }) => {
      const { data } = await supabase
        .rpc("publish_document_conversion_candidate", {
          p_candidate_token: candidateToken,
          p_num_pages: pageCount,
          p_updated_at: updatedAt,
        })
        .throwOnError();
      return parseDocumentArtifactCandidate(data);
    },
    deleteArtifactCandidate: deleteObject,
    acknowledgeArtifactCleanup: async (candidateToken) => {
      const { data } = await supabase
        .rpc("acknowledge_document_artifact_cleanup", {
          p_candidate_token: candidateToken,
        })
        .throwOnError();
      return parseDocumentArtifactCandidate(data);
    },
    markArtifactCleanupFailed: async ({ candidateToken, message }) => {
      const { data } = await supabase
        .rpc("mark_document_artifact_cleanup_failed", {
          p_candidate_token: candidateToken,
          p_error: message,
        })
        .throwOnError();
      return parseDocumentArtifactCandidate(data);
    },
    isFreePlan,
    downloadSourceBounded: downloadToBufferBounded,
    convertToPdf: convertToPdfDirect,
    countPdfPages: documentProcessingProvider.pageCount,
    uploadPdf: putBuffer,
    createClaimId: (document) =>
      takeJobClaimId(runJob, document.storagePath) ?? randomUUID(),
    createCandidateToken: randomUUID,
    nowIso: () => new Date().toISOString(),
    nowMs: Date.now,
    logger: {
      error: (message, context) => console.error(message, context),
      warn: (message, context) => console.warn(message, context),
    },
  };
};

/**
 * A transient failure waiting for an automatic retry: the document reads as
 * converting (`pending`), unclaimed, and keeps the code for the server.
 */
const buildRetryPendingUpdate = (
  failureCode: EngineErrorCode,
  updatedAt: string,
) => ({
  conversion_status: "pending" as const,
  conversion_claim_id: null,
  conversion_fallback_reason: failureCode,
  updated_at: updatedAt,
});

/**
 * A scheduler refusal of a transient kind (queue full, expired while waiting)
 * on an unclaimed document becomes a queued retry when one can be scheduled.
 * Returns true when it did.
 */
const persistUnclaimedRetryPending = async (
  job: DocumentProcessingJob,
  failure: EngineFailure,
): Promise<boolean> => {
  if (!isTransientConversionFailureCode(failure.code)) return false;
  const anyJobRun = conversionJobRuns.has(conversionRunKey(job));
  if (!anyJobRun && !backgroundJobsEnabled()) return false;
  const supabase = createSupabaseServiceClient();
  const { data: document } = await supabase
    .from("documents")
    .select("storage_path, conversion_status, conversion_claim_id")
    .eq("id", job.documentId)
    .eq("workspace_id", job.workspaceId)
    .maybeSingle()
    .throwOnError();
  // The job's run covers only the version it was made for.
  const jobRun = document ? jobRunFor(job, document.storage_path) : undefined;
  if (jobRun) jobRun.code = failure.code;
  if (jobRun === undefined && !backgroundJobsEnabled()) return false;
  if (
    !document ||
    document.conversion_claim_id != null ||
    (document.conversion_status !== "pending" &&
      document.conversion_status !== "failed")
  ) {
    return false;
  }
  const retrying =
    jobRun !== undefined ||
    (await scheduleConversionRetry({
      documentId: job.documentId,
      workspaceId: job.workspaceId,
      storagePath: document.storage_path,
      code: failure.code,
    }));
  if (!retrying) return false;
  await supabase
    .from("documents")
    .update(buildRetryPendingUpdate(failure.code, new Date().toISOString()))
    .eq("id", job.documentId)
    .eq("workspace_id", job.workspaceId)
    .eq("storage_path", document.storage_path)
    .in("conversion_status", ["pending", "failed"])
    .is("conversion_claim_id", null)
    .throwOnError();
  return true;
};

const persistUnclaimedSchedulerFailure = async (
  job: DocumentProcessingJob,
  failure: EngineFailure,
): Promise<void> => {
  if (await persistUnclaimedRetryPending(job, failure)) return;

  const supabase = createSupabaseServiceClient();
  const updatedAt = new Date().toISOString();
  await supabase
    .from("documents")
    .update(buildCoreFailureUpdateWithReason(failure.code, updatedAt))
    .eq("id", job.documentId)
    .eq("workspace_id", job.workspaceId)
    .in("conversion_status", ["pending", "failed"])
    .is("conversion_claim_id", null)
    .throwOnError();
};

const runDocumentProcessing = async (
  job: DocumentProcessingJob,
  options: DocumentProcessingOptions,
): Promise<void> => {
  const runner = createDocumentProcessingRunner(createRunnerDependencies(job));
  await runner(job, options);
};

const scheduler = createDocumentProcessingScheduler(runDocumentProcessing, 2, {
  onTaskFailure: async (job, failure) => {
    try {
      await persistUnclaimedSchedulerFailure(job, failure);
    } catch (error) {
      console.error("[processing] failed to persist scheduler rejection", {
        documentId: job.documentId,
        workspaceId: job.workspaceId,
        code: failure.code,
        error,
      });
    }
  },
});

export const processDocumentProcessingJob = (
  job: DocumentProcessingJob,
  options: DocumentProcessingOptions = {},
): Promise<void> =>
  scheduler.schedule(job, {
    ...options,
    deadlineAt:
      options.deadlineAt ??
      Date.now() + DOCUMENT_PROCESSING_OPERATION_TIMEOUT_MS,
  });

export const admitDocumentProcessingJob = (
  job: DocumentProcessingJob,
  options: DocumentProcessingOptions = {},
): SchedulerAdmission =>
  scheduler.admit(job, {
    ...options,
    deadlineAt:
      options.deadlineAt ??
      Date.now() + DOCUMENT_PROCESSING_OPERATION_TIMEOUT_MS,
  });
