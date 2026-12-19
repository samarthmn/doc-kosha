import type { z } from "zod";

/** Core job types. Add-on (extension) job types are plain strings. */
export type JobType = "document.convert" | "room.zip" | "room.zip.cleanup";

/** A core type or an add-on's own type name. */
export type AnyJobType = JobType | (string & {});

/** Lower-case letters, digits, dots, dashes and underscores (SQL check). */
export const JOB_TYPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export const JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "dead",
] as const;
/**
 * `queued`: waiting or between steps. `running`: claimed under a lease.
 * `failed`: the last attempt failed, a retry waits for `runAfter`.
 * `succeeded` and `dead` are final.
 */
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_ACTOR_TYPES = [
  "member",
  "viewer",
  "key",
  "agent",
  "system",
  "unknown",
] as const;
export type JobActorType = (typeof JOB_ACTOR_TYPES)[number];

/**
 * Who asked for the job. Same shape as the audit actor (task 13). `ref` names
 * a key, agent or system component, never a credential. No email addresses.
 */
export type JobActor = {
  type: JobActorType;
  userId?: string;
  ref?: string;
  linkId?: string;
  viewerKey?: string;
};

/** JSON a job may store as payload or progress. */
export type JobJson =
  | string
  | number
  | boolean
  | null
  | JobJson[]
  | { [key: string]: JobJson | undefined };

export type JobJsonObject = { [key: string]: JobJson | undefined };

/**
 * What one step returns.
 * - `continue`: progress saved, more to do; the job runs again soon.
 * - `done`: finished.
 * - `retry`: this attempt failed but may work later; retried with back-off
 *   until `maxAttempts`, then dead.
 * - `fail`: a persistent failure; dead at once.
 * `code` is a short machine code (see `safeReasons.ts`), never a message.
 */
export type JobStepResult<Progress extends JobJson = JobJson> =
  | { kind: "continue"; progress: Progress }
  | { kind: "done"; progress?: Progress }
  | { kind: "retry"; code: string }
  | { kind: "fail"; code: string };

/** The claimed job as a handler sees it. No lease token. */
export type ClaimedJobInfo = {
  id: string;
  type: string;
  workspaceId: string | null;
  actor: JobActor;
  /** Attempts since the job last made progress, this one included. */
  attempts: number;
  maxAttempts: number;
  /** Steps finished so far. */
  steps: number;
  createdAt: string;
};

export type JobStepContext<
  Payload = unknown,
  Progress extends JobJson = JobJson,
> = {
  job: ClaimedJobInfo;
  payload: Payload;
  /** What the last finished step saved, or null on the first step. */
  progress: Progress | null;
  /** Real time (ms since epoch) by which the step must return. */
  deadlineAt: number;
  /** Aborted when the step runs past its deadline. */
  signal: AbortSignal;
  /** Job time: real time, or the simulated date on staging. */
  now: () => Promise<Date>;
};

export type DeadJobContext<Payload = unknown> = {
  job: ClaimedJobInfo;
  /** The payload, when it still parses. */
  payload: Payload | null;
  code: string;
};

/**
 * A typed job handler. One step runs inside `stepTimeoutMs`, saves progress
 * by returning `continue`, and returns.
 */
export type JobHandler<
  Payload = unknown,
  Progress extends JobJson = JobJson,
> = {
  type: AnyJobType;
  /** Validates the stored payload before every step. */
  payloadSchema: z.ZodType<Payload>;
  /** Time one step may take. Defaults to BACKGROUND_JOB_STEP_TIME_BUDGET_MS. */
  stepTimeoutMs?: number;
  /** Used by `enqueueJob` when the caller gives none. */
  maxAttempts?: number;
  runStep(
    ctx: JobStepContext<Payload, Progress>,
  ): Promise<JobStepResult<Progress>>;
  /**
   * Called once when the job goes dead, whatever the path (retries used up,
   * persistent failure, a worker that kept stopping). Errors are logged.
   */
  onDead?(ctx: DeadJobContext<Payload>): Promise<void>;
};

export type EnqueueJobInput = {
  type: AnyJobType;
  workspaceId: string | null;
  payload: JobJsonObject;
  actor: JobActor;
  /** With `type`, identifies the job: the same key returns the same job. */
  idempotencyKey: string;
  maxAttempts?: number;
  runAfter?: Date;
  /**
   * Start a job that already succeeded or died again under the same key.
   * An active job under the key is always returned as it is.
   */
  restartFinished?: boolean;
};

export type EnqueueJobResult = {
  id: string;
  status: JobStatus;
  created: boolean;
  restarted: boolean;
};

/** A job's state for status routes. No payload and no lease token. */
export type JobStatusView = {
  id: string;
  type: string;
  workspaceId: string | null;
  status: JobStatus;
  progress: JobJson | null;
  actor: JobActor;
  attempts: number;
  maxAttempts: number;
  steps: number;
  runAfter: string;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  finishedAt: string | null;
};

/** One entry of the dead list. No payload, actor, email or raw error. */
export type DeadJobView = {
  id: string;
  type: string;
  workspaceId: string | null;
  attempts: number;
  maxAttempts: number;
  steps: number;
  errorCode: string | null;
  safeReason: string;
  progress: JobJson | null;
  createdAt: string;
  lastRunAt: string | null;
  deadAt: string | null;
};

export type ProcessDueJobsResult = {
  /** True when `BACKGROUND_JOBS=off`: nothing was claimed. */
  disabled: boolean;
  claimed: number;
  succeeded: number;
  continued: number;
  retried: number;
  dead: number;
  /** Writes refused because the lease had been taken over. */
  stale: number;
};
