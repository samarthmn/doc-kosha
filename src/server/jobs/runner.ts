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
  claimJobRow,
  failJobRow,
  finishJobRow,
  retryJobRow,
  saveJobProgressRow,
  type ClaimedJobRow,
} from "@/server/jobs/db";
import {
  getJobExtensionBridge,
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

export type { JobDeadEvent };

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
    case "continue": {
      if (await saveJobProgressRow(lease, result.progress)) {
        tally.continued += 1;
      } else {
        tally.stale += 1;
      }
      return;
    }
    case "done": {
      if (await finishJobRow(lease, result.progress)) {
        tally.succeeded += 1;
      } else {
        tally.stale += 1;
      }
      return;
    }
    case "retry": {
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
      await settleDead(result.code, payload);
      return;
    }
  }
};

/**
 * Claims and runs due jobs one at a time until `budgetMs` (capped at
 * `JOB_PROCESS_MAX_BUDGET_MS`) has passed or nothing is due. Each claimed job
 * runs one step. `jobId` limits the tick to that job (operator "run now").
 * Does nothing while `BACKGROUND_JOBS=off`.
 */
export const processDueJobs = async (options: {
  budgetMs: number;
  jobId?: string;
}): Promise<ProcessDueJobsResult> => {
  const tally: Tally = {
    claimed: 0,
    succeeded: 0,
    continued: 0,
    retried: 0,
    dead: 0,
    stale: 0,
  };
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
