import {
  BACKGROUND_JOB_LEASE_MS,
  BACKGROUND_JOB_RETRY_BASE_MS,
  BACKGROUND_JOB_RETRY_MAX_MS,
  BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
} from "@/lib/constants";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { jobsNow } from "@/server/jobs/clock";
import { registerCoreJobHandlers } from "@/server/jobs/coreHandlers";
import {
  cancelClaimedJobRow,
  claimJobCleanupRow,
  claimJobRow,
  claimWorkspaceCleanupRow,
  failJobRow,
  finishJobCleanupRow,
  getJobRow,
  retryJobRow,
  settleJobStepRow,
  type ClaimedJobRow,
  type CleanupJobRow,
} from "@/server/jobs/db";
import {
  getJobExtensionBridge,
  type JobCancelledEvent,
  type JobDeadEvent,
} from "@/server/jobs/extensionBridge";
import {
  getRegisteredJobHandler,
  registeredJobHandlers,
} from "@/server/jobs/registry";
import { safeReasonFor } from "@/server/jobs/safeReasons";
import type {
  ClaimedJobInfo,
  JobHandler,
  JobJson,
  JobStepResult,
  ProcessDueJobsResult,
} from "@/server/jobs/types";

/** A tick never claims a new job after this much of its budget is used. */
export const JOB_PROCESS_MAX_BUDGET_MS = 60_000;
/**
 * The longest one tick may keep working, claim window plus its last step.
 * Below the process route's 300 s `maxDuration`.
 */
const JOB_PROCESS_HARD_LIMIT_MS = 280_000;
/** How long past its deadline a step may run before the runner gives up. */
const STEP_OVERRUN_GRACE_MS = 15_000;
/** A lease outlives the longest step by this much. */
const LEASE_MARGIN_MS = 30_000;
/** Upper bound on claims per tick, so a tick always ends. */
const MAX_CLAIMS_PER_TICK = 50;

const ERROR_CODE_PATTERN = /^[a-z0-9][a-z0-9_.]{0,63}$/;
/**
 * A cancelled job's cleanup is claimed at most this often; after that the
 * handler's cleanup is skipped (and logged) so a cleanup that keeps stopping
 * its worker cannot hold the job forever.
 */
const MAX_CLEANUP_ATTEMPTS = 3;

export type { JobCancelledEvent, JobDeadEvent };

/**
 * The handler for a job type: a core handler, else the add-on's through the
 * installed extension bridge. Core types always win. This is the one place
 * job types are resolved.
 */
export const resolveHandler = (type: string): JobHandler | undefined => {
  registerCoreJobHandlers();
  const core = getRegisteredJobHandler(type);
  if (core) return core;
  try {
    return getJobExtensionBridge()?.lookupHandler(type);
  } catch (error) {
    console.error("[jobs] add-on handler lookup failed", { type, error });
    return undefined;
  }
};

/**
 * Runs once for every job that goes dead: the server log, the handler's own
 * `onDead`, then the add-on hook. Never throws.
 */
export const onJobDead = async (
  job: ClaimedJobInfo,
  code: string,
  handler: JobHandler | undefined,
  payload: unknown,
): Promise<void> => {
  const event: JobDeadEvent = {
    jobId: job.id,
    type: job.type,
    workspaceId: job.workspaceId,
    attempts: job.attempts,
    errorCode: code,
    safeReason: safeReasonFor(code),
  };
  console.warn("[jobs] job is dead", event);
  if (handler?.onDead) {
    try {
      await handler.onDead({ job, payload, code });
    } catch (error) {
      console.error("[jobs] onDead failed", { jobId: job.id, error });
    }
  }
  try {
    await getJobExtensionBridge()?.onDead(event);
  } catch (error) {
    console.error("[jobs] job.dead hook failed", { jobId: job.id, error });
  }
};

/** The claim lease: the longest core step plus a margin. */
const claimLeaseMs = (): number => {
  registerCoreJobHandlers();
  const longestStep = registeredJobHandlers().reduce(
    (longest, handler) =>
      Math.max(
        longest,
        handler.stepTimeoutMs ?? BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
      ),
    BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
  );
  return Math.max(
    BACKGROUND_JOB_LEASE_MS,
    longestStep + STEP_OVERRUN_GRACE_MS + LEASE_MARGIN_MS,
  );
};

const toClaimedJobInfo = (row: ClaimedJobRow): ClaimedJobInfo => ({
  id: row.id,
  type: row.type,
  workspaceId: row.workspace_id,
  actor: row.actor,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  steps: row.steps,
  createdAt: row.created_at,
});

const STEP_TIMED_OUT = Symbol("step-timed-out");

/** Runs one step; a crash or an overrun becomes a retry with a code. */
const runStep = async (
  handler: JobHandler,
  row: ClaimedJobRow,
  job: ClaimedJobInfo,
  payload: unknown,
  deadlineAt: number,
): Promise<JobStepResult> => {
  const controller = new AbortController();
  const overrun = Promise.withResolvers<typeof STEP_TIMED_OUT>();
  const timer = setTimeout(
    () => overrun.resolve(STEP_TIMED_OUT),
    Math.max(0, deadlineAt - Date.now()) + STEP_OVERRUN_GRACE_MS,
  );
  try {
    const result = await Promise.race([
      handler.runStep({
        job,
        payload,
        progress: row.progress,
        deadlineAt,
        signal: controller.signal,
        now: jobsNow,
      }),
      overrun.promise,
    ]);
    if (result === STEP_TIMED_OUT) {
      controller.abort();
      console.error("[jobs] step ran past its deadline", {
        jobId: job.id,
        type: job.type,
      });
      return { kind: "retry", code: "step_timed_out" };
    }
    if (
      (result.kind === "retry" || result.kind === "fail") &&
      !ERROR_CODE_PATTERN.test(result.code)
    ) {
      console.error("[jobs] handler returned an invalid error code", {
        jobId: job.id,
        type: job.type,
      });
      return { kind: result.kind, code: "handler_crashed" };
    }
    return result;
  } catch (error) {
    // The raw error stays in the server log; the row gets a code.
    console.error("[jobs] step failed", {
      jobId: job.id,
      type: job.type,
      error,
    });
    return { kind: "retry", code: "handler_crashed" };
  } finally {
    clearTimeout(timer);
  }
};

type Tally = Omit<ProcessDueJobsResult, "disabled">;

const emptyTally = (): Tally => ({
  claimed: 0,
  succeeded: 0,
  continued: 0,
  retried: 0,
  dead: 0,
  cancelled: 0,
  cleanedUp: 0,
  stale: 0,
});

const runClaimedJob = async (
  row: ClaimedJobRow,
  leaseMs: number,
  hardDeadlineAt: number,
  tally: Tally,
): Promise<void> => {
  const job = toClaimedJobInfo(row);
  const lease = { jobId: row.id, leaseToken: row.lease_token };
  const handler = resolveHandler(row.type);

  const settleDead = async (code: string, payload: unknown): Promise<void> => {
    if (await failJobRow(lease, code)) {
      tally.dead += 1;
      await onJobDead(job, code, handler, payload);
    } else {
      tally.stale += 1;
    }
  };

  // A cancel asked for while the job ran (or waited after a step): it stops
  // here, before another step. Its cleanup runs in the cleanup pass.
  if (row.cancel_requested_at !== null) {
    if (await cancelClaimedJobRow(lease)) tally.cancelled += 1;
    else tally.stale += 1;
    return;
  }

  // A running job whose lease expired is claimed again with one more
  // attempt; past max_attempts its worker kept stopping, so it is dead.
  if (row.attempts > row.max_attempts) {
    // Pass the payload when it still parses, so the handler's onDead can
    // settle what the job was working on (a conversion must not stay
    // "converting" forever).
    const parsed = handler?.payloadSchema.safeParse(row.payload);
    await settleDead("lease_expired", parsed?.success ? parsed.data : null);
    return;
  }

  if (!handler) {
    console.error("[jobs] no handler for job type", {
      jobId: job.id,
      type: job.type,
    });
    const status = await retryJobRow(lease, {
      code: "handler_missing",
      baseMs: BACKGROUND_JOB_RETRY_BASE_MS,
      maxMs: BACKGROUND_JOB_RETRY_MAX_MS,
    });
    if (status === "dead") {
      tally.dead += 1;
      await onJobDead(job, "handler_missing", undefined, null);
    } else if (status === "failed") {
      tally.retried += 1;
    } else {
      tally.stale += 1;
    }
    return;
  }

  const parsedPayload = handler.payloadSchema.safeParse(row.payload);
  if (!parsedPayload.success) {
    console.error("[jobs] job payload is invalid", {
      jobId: job.id,
      type: job.type,
      issues: parsedPayload.error.issues.map((issue) => issue.path.join(".")),
    });
    await settleDead("invalid_payload", null);
    return;
  }
  const payload = parsedPayload.data;

  const now = Date.now();
  const stepMs = Math.max(
    1_000,
    Math.min(
      handler.stepTimeoutMs ?? BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
      leaseMs - STEP_OVERRUN_GRACE_MS - LEASE_MARGIN_MS,
      hardDeadlineAt - now - STEP_OVERRUN_GRACE_MS,
    ),
  );
  const result = await runStep(handler, row, job, payload, now + stepMs);

  switch (result.kind) {
    case "continue":
    case "done": {
      // A cancel asked for during the step wins here, in the same write.
      const status = await settleJobStepRow(lease, {
        done: result.kind === "done",
        progress: result.progress,
      });
      if (status === "queued") tally.continued += 1;
      else if (status === "succeeded") tally.succeeded += 1;
      else if (status === "cancelled") tally.cancelled += 1;
      else tally.stale += 1;
      return;
    }
    case "retry": {
      // A cancelled job is not retried.
      if (await cancelClaimedJobRow(lease)) {
        tally.cancelled += 1;
        return;
      }
      const status = await retryJobRow(lease, {
        code: result.code,
        baseMs: BACKGROUND_JOB_RETRY_BASE_MS,
        maxMs: BACKGROUND_JOB_RETRY_MAX_MS,
      });
      if (status === "dead") {
        tally.dead += 1;
        await onJobDead(job, result.code, handler, payload);
      } else if (status === "failed") {
        tally.retried += 1;
      } else {
        tally.stale += 1;
      }
      return;
    }
    case "fail": {
      if (await cancelClaimedJobRow(lease)) {
        tally.cancelled += 1;
        return;
      }
      await settleDead(result.code, payload);
      return;
    }
  }
};

const toCleanupJobInfo = (row: CleanupJobRow): ClaimedJobInfo => ({
  id: row.id,
  type: row.type,
  workspaceId: row.workspace_id,
  actor: row.actor,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  steps: row.steps,
  createdAt: row.created_at,
});

const CLEANUP_TIMED_OUT = Symbol("cleanup-timed-out");

/**
 * Runs the cleanup of a cancelled job once: the handler's `onCancelled`
 * (within one step's time), then the add-on's `job.cancelled` hook, then
 * the flag is cleared and the saved progress removed. A worker that stops
 * before the end leaves the lease to run out, and the cleanup is claimed
 * again, at most MAX_CLEANUP_ATTEMPTS times. Never throws for a handler
 * error; database errors reach the caller.
 */
const runCancelledCleanup = async (
  row: CleanupJobRow,
  leaseMs: number,
  hardDeadlineAt: number,
  tally: Tally,
): Promise<void> => {
  const job = toCleanupJobInfo(row);
  const lease = { jobId: row.id, leaseToken: row.lease_token };
  const handler = resolveHandler(row.type);

  if (row.cleanup_attempts > MAX_CLEANUP_ATTEMPTS) {
    console.error("[jobs] cleanup of a cancelled job gave up", {
      jobId: job.id,
      type: job.type,
      cleanupAttempts: row.cleanup_attempts,
    });
  } else if (handler?.onCancelled) {
    const parsed = handler.payloadSchema.safeParse(row.payload);
    const now = Date.now();
    const cleanupMs = Math.max(
      1_000,
      Math.min(
        handler.stepTimeoutMs ?? BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
        leaseMs - STEP_OVERRUN_GRACE_MS - LEASE_MARGIN_MS,
        hardDeadlineAt - now - STEP_OVERRUN_GRACE_MS,
      ),
    );
    const controller = new AbortController();
    const overrun = Promise.withResolvers<typeof CLEANUP_TIMED_OUT>();
    const timer = setTimeout(
      () => overrun.resolve(CLEANUP_TIMED_OUT),
      cleanupMs + STEP_OVERRUN_GRACE_MS,
    );
    try {
      const outcome = await Promise.race([
        handler.onCancelled({
          job,
          payload: parsed.success ? parsed.data : null,
          progress: row.progress,
          deadlineAt: now + cleanupMs,
          signal: controller.signal,
        }),
        overrun.promise,
      ]);
      if (outcome === CLEANUP_TIMED_OUT) {
        controller.abort();
        console.error("[jobs] onCancelled ran past its deadline", {
          jobId: job.id,
          type: job.type,
        });
      }
    } catch (error) {
      console.error("[jobs] onCancelled failed", { jobId: job.id, error });
    } finally {
      clearTimeout(timer);
    }
  }

  const event: JobCancelledEvent = {
    jobId: job.id,
    type: job.type,
    workspaceId: job.workspaceId,
    attempts: job.attempts,
  };
  console.info("[jobs] job is cancelled", event);
  try {
    await getJobExtensionBridge()?.onCancelled?.(event);
  } catch (error) {
    console.error("[jobs] job.cancelled hook failed", { jobId: job.id, error });
  }

  if (await finishJobCleanupRow(lease)) {
    tally.cleanedUp += 1;
  } else {
    tally.stale += 1;
  }
};

/**
 * Claims and runs due jobs one at a time until `budgetMs` (capped at
 * `JOB_PROCESS_MAX_BUDGET_MS`) has passed or nothing is due. Each claimed job
 * runs one step; a cancelled job's cleanup counts as one claim. `jobId` limits the tick to that job (operator "run now").
 * Does nothing while `BACKGROUND_JOBS=off`.
 */
export const processDueJobs = async (options: {
  budgetMs: number;
  jobId?: string;
}): Promise<ProcessDueJobsResult> => {
  const tally = emptyTally();
  if (!backgroundJobsEnabled()) return { disabled: true, ...tally };

  const startedAt = Date.now();
  const budgetMs = Math.min(
    JOB_PROCESS_MAX_BUDGET_MS,
    Math.max(0, options.budgetMs),
  );
  const hardDeadlineAt = startedAt + JOB_PROCESS_HARD_LIMIT_MS;
  const leaseMs = claimLeaseMs();

  while (
    Date.now() - startedAt < budgetMs &&
    tally.claimed < MAX_CLAIMS_PER_TICK
  ) {
    // Cleanups of cancelled jobs first: they are short and release what
    // the job held.
    let cleanup: CleanupJobRow | null;
    try {
      cleanup = await claimJobCleanupRow({ leaseMs, jobId: options.jobId });
    } catch (error) {
      console.error("[jobs] cleanup claim failed", { error });
      break;
    }
    if (cleanup) {
      tally.claimed += 1;
      try {
        await runCancelledCleanup(cleanup, leaseMs, hardDeadlineAt, tally);
      } catch (error) {
        // The lease runs out and the cleanup is claimed again later.
        console.error("[jobs] cleaning up a cancelled job failed", {
          jobId: cleanup.id,
          type: cleanup.type,
          error,
        });
        break;
      }
      continue;
    }

    let row: ClaimedJobRow | null;
    try {
      row = await claimJobRow({ leaseMs, jobId: options.jobId });
    } catch (error) {
      console.error("[jobs] claim failed", { error });
      break;
    }
    if (!row) break;
    tally.claimed += 1;
    try {
      await runClaimedJob(row, leaseMs, hardDeadlineAt, tally);
    } catch (error) {
      // The lease runs out and the job is claimed again later.
      console.error("[jobs] settling a job failed", {
        jobId: row.id,
        type: row.type,
        error,
      });
      break;
    }
  }

  return { disabled: false, ...tally };
};

export type WorkspaceCleanupResult = Tally & {
  /** What the named job saved last; null without `jobId`. */
  progress: JobJson | null;
};

/**
 * Runs the clean-ups of deleted workspaces that are due, or only `jobId`,
 * until `budgetMs` has passed. A deletion must finish on every installation,
 * so this works while `BACKGROUND_JOBS=off` too: the app calls it right after
 * a deletion, and the lifecycle call every minute. Never throws.
 */
export const processWorkspaceCleanupJobs = async (options: {
  budgetMs: number;
  jobId?: string;
}): Promise<WorkspaceCleanupResult> => {
  const tally = emptyTally();
  let progress: JobJson | null = null;
  const startedAt = Date.now();
  const budgetMs = Math.min(
    JOB_PROCESS_MAX_BUDGET_MS,
    Math.max(0, options.budgetMs),
  );
  const hardDeadlineAt = startedAt + JOB_PROCESS_HARD_LIMIT_MS;
  const leaseMs = claimLeaseMs();

  try {
    while (
      Date.now() - startedAt < budgetMs &&
      tally.claimed < MAX_CLAIMS_PER_TICK
    ) {
      const row = await claimWorkspaceCleanupRow({
        leaseMs,
        jobId: options.jobId,
      });
      if (!row) break;
      tally.claimed += 1;
      await runClaimedJob(row, leaseMs, hardDeadlineAt, tally);
      if (options.jobId) {
        progress = (await getJobRow(options.jobId))?.progress ?? progress;
      }
    }
  } catch (error) {
    // The job stays; a lease that was taken runs out and it is claimed again.
    console.error("[jobs] workspace clean-up failed", {
      jobId: options.jobId ?? null,
      error,
    });
  }

  return { ...tally, progress };
};
