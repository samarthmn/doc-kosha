import { BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS } from "@/lib/constants";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { enqueueJobRow, getJobRow, runJobNowRow } from "@/server/jobs/db";
import { getRegisteredJobHandler } from "@/server/jobs/registry";
import {
  JOB_TYPE_PATTERN,
  type EnqueueJobInput,
  type EnqueueJobResult,
  type JobStatusView,
} from "@/server/jobs/types";

/** Thrown by `enqueueJob` while `BACKGROUND_JOBS=off`. */
export class BackgroundJobsDisabledError extends Error {
  constructor() {
    super("Background jobs are switched off");
    this.name = "BackgroundJobsDisabledError";
  }
}

const MAX_ATTEMPTS_CEILING = 50;

/**
 * Adds a job, or returns the job already stored under `(type,
 * idempotencyKey)`. Callers check `backgroundJobsEnabled()` first; while the
 * switch is off this throws `BackgroundJobsDisabledError` and stores nothing.
 */
export const enqueueJob = async (
  input: EnqueueJobInput,
): Promise<EnqueueJobResult> => {
  if (!backgroundJobsEnabled()) throw new BackgroundJobsDisabledError();
  if (!JOB_TYPE_PATTERN.test(input.type)) {
    throw new Error(`Invalid job type: ${input.type}`);
  }
  const idempotencyKey = input.idempotencyKey.trim();
  if (idempotencyKey.length === 0 || idempotencyKey.length > 512) {
    throw new Error("Job idempotency key must be 1 to 512 characters");
  }
  const requestedAttempts =
    input.maxAttempts ??
    getRegisteredJobHandler(input.type)?.maxAttempts ??
    BACKGROUND_JOB_DEFAULT_MAX_ATTEMPTS;
  const maxAttempts = Math.min(
    MAX_ATTEMPTS_CEILING,
    Math.max(1, Math.floor(requestedAttempts)),
  );
  return enqueueJobRow({ ...input, idempotencyKey, maxAttempts });
};

/** A job's state without payload or lease token, or null when unknown. */
export const getJobStatus = (jobId: string): Promise<JobStatusView | null> =>
  getJobRow(jobId);

/**
 * Makes a waiting (queued or failed) job due at the current job time. For
 * the staging "run now" control. Returns false when no such job waits.
 */
export const makeJobDueNow = (jobId: string): Promise<boolean> =>
  runJobNowRow(jobId);
