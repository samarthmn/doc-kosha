import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Json } from "@/types/generated/supabase";
import {
  JOB_ACTOR_TYPES,
  JOB_STATUSES,
  type EnqueueJobInput,
  type EnqueueJobResult,
  type JobActor,
  type JobJson,
  type JobStatusView,
} from "@/server/jobs/types";

/**
 * The job functions from `20261218100300_background_jobs.sql`,
 * `20261222100500_background_job_cancel.sql` and
 * `20261227100000_workspace_deletion.sql`. The generated
 * database types are regenerated once at integration, so this module calls
 * the functions through this narrow local schema and validates every answer.
 */
type JobsDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      background_jobs_now: { Args: never; Returns: string };
      set_background_job_clock: {
        Args: { p_now: string | null };
        Returns: Json;
      };
      enqueue_background_job: {
        Args: {
          p_type: string;
          p_workspace_id: string | null;
          p_payload: Json;
          p_actor: Json;
          p_idempotency_key: string;
          p_max_attempts: number | null;
          p_run_after: string | null;
          p_restart_finished: boolean;
        };
        Returns: Json;
      };
      claim_background_job: {
        Args: { p_lease_ms: number; p_job_id: string | null };
        Returns: Json;
      };
      save_background_job_progress: {
        Args: { p_job_id: string; p_lease_token: string; p_progress: Json };
        Returns: boolean;
      };
      finish_background_job: {
        Args: {
          p_job_id: string;
          p_lease_token: string;
          p_progress: Json | null;
        };
        Returns: boolean;
      };
      retry_background_job: {
        Args: {
          p_job_id: string;
          p_lease_token: string;
          p_error_code: string;
          p_base_ms: number;
          p_max_ms: number;
        };
        Returns: string | null;
      };
      fail_background_job: {
        Args: { p_job_id: string; p_lease_token: string; p_error_code: string };
        Returns: boolean;
      };
      run_background_job_now: {
        Args: { p_job_id: string };
        Returns: boolean;
      };
      get_background_job: { Args: { p_job_id: string }; Returns: Json };
      get_background_job_in_workspace: {
        Args: { p_job_id: string; p_workspace_id: string };
        Returns: Json;
      };
      request_background_job_cancel: {
        Args: { p_job_id: string; p_workspace_id: string };
        Returns: Json;
      };
      settle_background_job_step: {
        Args: {
          p_job_id: string;
          p_lease_token: string;
          p_done: boolean;
          p_progress: Json | null;
        };
        Returns: string | null;
      };
      cancel_claimed_background_job: {
        Args: { p_job_id: string; p_lease_token: string };
        Returns: boolean;
      };
      claim_background_job_cleanup: {
        Args: { p_lease_ms: number; p_job_id: string | null };
        Returns: Json;
      };
      finish_background_job_cleanup: {
        Args: { p_job_id: string; p_lease_token: string };
        Returns: boolean;
      };
      clear_background_job_progress: {
        Args: { p_job_id: string };
        Returns: boolean;
      };
      list_dead_background_jobs: {
        Args: { p_limit: number; p_type: string | null };
        Returns: Json;
      };
      claim_workspace_cleanup_job: {
        Args: { p_lease_ms: number; p_job_id: string | null };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const jobsClient = (): SupabaseClient<JobsDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<JobsDatabase>;

const jsonSchema: z.ZodType<JobJson> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonSchema),
    z.record(z.string(), jsonSchema),
  ]),
);

const actorSchema: z.ZodType<JobActor> = z
  .object({
    type: z.enum(JOB_ACTOR_TYPES),
    userId: z.string().optional(),
    ref: z.string().optional(),
    linkId: z.string().optional(),
    viewerKey: z.string().optional(),
  })
  .catch({ type: "unknown" });

// Ids come from the database; fixtures may use ids that are not RFC-shaped.
const idSchema = z.string().min(1).max(64);
const timestamp = z.string().min(1);
const nullableTimestamp = timestamp.nullable().optional().default(null);

const claimedRowSchema = z.object({
  id: idSchema,
  type: z.string().min(1),
  workspace_id: idSchema.nullable(),
  status: z.literal("running"),
  payload: jsonSchema,
  progress: jsonSchema.nullable().optional().default(null),
  actor: actorSchema,
  attempts: z.number().int(),
  max_attempts: z.number().int(),
  steps: z.number().int(),
  lease_token: idSchema,
  cancel_requested_at: nullableTimestamp,
  created_at: timestamp,
});

export type ClaimedJobRow = z.infer<typeof claimedRowSchema>;

/** A cancelled job claimed for its cleanup. */
const cleanupRowSchema = z.object({
  id: idSchema,
  type: z.string().min(1),
  workspace_id: idSchema.nullable(),
  status: z.literal("cancelled"),
  payload: jsonSchema,
  progress: jsonSchema.nullable().optional().default(null),
  actor: actorSchema,
  attempts: z.number().int(),
  max_attempts: z.number().int(),
  steps: z.number().int(),
  lease_token: idSchema,
  cleanup_attempts: z.number().int(),
  created_at: timestamp,
});

export type CleanupJobRow = z.infer<typeof cleanupRowSchema>;

const statusRowSchema = z.object({
  id: idSchema,
  type: z.string().min(1),
  workspace_id: idSchema.nullable(),
  status: z.enum(JOB_STATUSES),
  progress: jsonSchema.nullable().optional().default(null),
  actor: actorSchema,
  attempts: z.number().int(),
  max_attempts: z.number().int(),
  steps: z.number().int(),
  run_after: timestamp,
  last_error_code: z.string().nullable().optional().default(null),
  cancel_requested_at: nullableTimestamp,
  created_at: timestamp,
  updated_at: timestamp,
  last_run_at: nullableTimestamp,
  finished_at: nullableTimestamp,
});

type StatusRow = z.infer<typeof statusRowSchema>;

const statusRowWithPayloadSchema = statusRowSchema.extend({
  payload: jsonSchema,
});

const deadRowSchema = z.object({
  id: idSchema,
  type: z.string().min(1),
  workspace_id: idSchema.nullable(),
  attempts: z.number().int(),
  max_attempts: z.number().int(),
  steps: z.number().int(),
  last_error_code: z.string().nullable().optional().default(null),
  progress: jsonSchema.nullable().optional().default(null),
  created_at: timestamp,
  last_run_at: nullableTimestamp,
  finished_at: nullableTimestamp,
});

type DeadJobRow = z.infer<typeof deadRowSchema>;

const enqueueResultSchema = z.object({
  id: idSchema,
  status: z.enum(JOB_STATUSES),
  created: z.boolean(),
  restarted: z.boolean(),
});

const clockSchema = z.object({
  now: timestamp,
  offsetMs: z.number(),
});

export const enqueueJobRow = async (
  input: EnqueueJobInput & { maxAttempts: number },
): Promise<EnqueueJobResult> => {
  const { data } = await jobsClient()
    .rpc("enqueue_background_job", {
      p_type: input.type,
      p_workspace_id: input.workspaceId,
      p_payload: input.payload as Json,
      p_actor: input.actor as Json,
      p_idempotency_key: input.idempotencyKey,
      p_max_attempts: input.maxAttempts,
      p_run_after: input.runAfter ? input.runAfter.toISOString() : null,
      p_restart_finished: input.restartFinished === true,
    })
    .throwOnError();
  return enqueueResultSchema.parse(data);
};

export const claimJobRow = async (args: {
  leaseMs: number;
  jobId?: string;
}): Promise<ClaimedJobRow | null> => {
  const { data } = await jobsClient()
    .rpc("claim_background_job", {
      p_lease_ms: Math.max(1_000, Math.round(args.leaseMs)),
      p_job_id: args.jobId ?? null,
    })
    .throwOnError();
  if (data == null) return null;
  return claimedRowSchema.parse(data);
};

/**
 * Claims one due clean-up of a deleted workspace, or the one named. Also
 * removes the clean-ups that finished, so no row names a deleted workspace.
 */
export const claimWorkspaceCleanupRow = async (args: {
  leaseMs: number;
  jobId?: string;
}): Promise<ClaimedJobRow | null> => {
  const { data } = await jobsClient()
    .rpc("claim_workspace_cleanup_job", {
      p_lease_ms: Math.max(1_000, Math.round(args.leaseMs)),
      p_job_id: args.jobId ?? null,
    })
    .throwOnError();
  if (data == null) return null;
  return claimedRowSchema.parse(data);
};

type LeaseRef = { jobId: string; leaseToken: string };

export const saveJobProgressRow = async (
  lease: LeaseRef,
  progress: JobJson,
): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("save_background_job_progress", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
      p_progress: progress as Json,
    })
    .throwOnError();
  return data === true;
};

export const finishJobRow = async (
  lease: LeaseRef,
  progress: JobJson | undefined,
): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("finish_background_job", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
      p_progress: progress === undefined ? null : (progress as Json),
    })
    .throwOnError();
  return data === true;
};

/** Returns the new status (`failed` or `dead`), or null for a stale lease. */
export const retryJobRow = async (
  lease: LeaseRef,
  args: { code: string; baseMs: number; maxMs: number },
): Promise<"failed" | "dead" | null> => {
  const { data } = await jobsClient()
    .rpc("retry_background_job", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
      p_error_code: args.code,
      p_base_ms: Math.round(args.baseMs),
      p_max_ms: Math.round(args.maxMs),
    })
    .throwOnError();
  return data === "failed" || data === "dead" ? data : null;
};

export const failJobRow = async (
  lease: LeaseRef,
  code: string,
): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("fail_background_job", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
      p_error_code: code,
    })
    .throwOnError();
  return data === true;
};

export const runJobNowRow = async (jobId: string): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("run_background_job_now", { p_job_id: jobId })
    .throwOnError();
  return data === true;
};

export const getJobRow = async (
  jobId: string,
): Promise<JobStatusView | null> => {
  const { data } = await jobsClient()
    .rpc("get_background_job", { p_job_id: jobId })
    .throwOnError();
  if (data == null) return null;
  return toStatusView(statusRowSchema.parse(data));
};

const toStatusView = (row: StatusRow): JobStatusView => ({
  id: row.id,
  type: row.type,
  workspaceId: row.workspace_id,
  status: row.status,
  progress: row.progress,
  actor: row.actor,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  steps: row.steps,
  runAfter: row.run_after,
  lastErrorCode: row.last_error_code,
  cancelRequestedAt: row.cancel_requested_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastRunAt: row.last_run_at,
  finishedAt: row.finished_at,
});

/**
 * A job of one workspace with its payload, for a caller's access checks.
 * Null for a job of another workspace or one that does not exist.
 */
export const getJobInWorkspaceRow = async (
  jobId: string,
  workspaceId: string,
): Promise<{ view: JobStatusView; payload: JobJson } | null> => {
  const { data } = await jobsClient()
    .rpc("get_background_job_in_workspace", {
      p_job_id: jobId,
      p_workspace_id: workspaceId,
    })
    .throwOnError();
  if (data == null) return null;
  const row = statusRowWithPayloadSchema.parse(data);
  return { view: toStatusView(row), payload: row.payload };
};

/**
 * Cancels a waiting job at once, or marks a running one to stop when its
 * step returns. Null when the job is not in the workspace.
 */
export const requestJobCancelRow = async (
  jobId: string,
  workspaceId: string,
): Promise<JobStatusView | null> => {
  const { data } = await jobsClient()
    .rpc("request_background_job_cancel", {
      p_job_id: jobId,
      p_workspace_id: workspaceId,
    })
    .throwOnError();
  if (data == null) return null;
  return toStatusView(statusRowSchema.parse(data));
};

/**
 * Settles a step that continued or finished. A cancel asked for meanwhile
 * wins: the job is cancelled and a final result is not saved. Null for a
 * stale lease.
 */
export const settleJobStepRow = async (
  lease: LeaseRef,
  step: { done: boolean; progress: JobJson | undefined },
): Promise<"queued" | "succeeded" | "cancelled" | null> => {
  const { data } = await jobsClient()
    .rpc("settle_background_job_step", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
      p_done: step.done,
      p_progress: step.progress === undefined ? null : (step.progress as Json),
    })
    .throwOnError();
  return data === "queued" || data === "succeeded" || data === "cancelled"
    ? data
    : null;
};

/** Cancels a claimed job when a cancel was asked for. False otherwise. */
export const cancelClaimedJobRow = async (
  lease: LeaseRef,
): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("cancel_claimed_background_job", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
    })
    .throwOnError();
  return data === true;
};

/** Claims one cancelled job whose cleanup has not run yet. */
export const claimJobCleanupRow = async (args: {
  leaseMs: number;
  jobId?: string;
}): Promise<CleanupJobRow | null> => {
  const { data } = await jobsClient()
    .rpc("claim_background_job_cleanup", {
      p_lease_ms: Math.max(1_000, Math.round(args.leaseMs)),
      p_job_id: args.jobId ?? null,
    })
    .throwOnError();
  if (data == null) return null;
  return cleanupRowSchema.parse(data);
};

/** Marks a cancelled job's cleanup done and removes its saved progress. */
export const finishJobCleanupRow = async (
  lease: LeaseRef,
): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("finish_background_job_cleanup", {
      p_job_id: lease.jobId,
      p_lease_token: lease.leaseToken,
    })
    .throwOnError();
  return data === true;
};

/**
 * Removes the saved progress of a dead job (or a cancelled one whose cleanup
 * ran). For handlers whose progress must not outlive the job.
 */
export const clearJobProgressRow = async (jobId: string): Promise<boolean> => {
  const { data } = await jobsClient()
    .rpc("clear_background_job_progress", { p_job_id: jobId })
    .throwOnError();
  return data === true;
};

export const listDeadJobRows = async (args: {
  limit: number;
  type?: string;
}): Promise<DeadJobRow[]> => {
  const { data } = await jobsClient()
    .rpc("list_dead_background_jobs", {
      p_limit: args.limit,
      p_type: args.type ?? null,
    })
    .throwOnError();
  return z.array(deadRowSchema).parse(data ?? []);
};

export const readJobClock = async (): Promise<Date> => {
  const { data } = await jobsClient().rpc("background_jobs_now").throwOnError();
  const parsed = timestamp.parse(data);
  const date = new Date(parsed);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("Job clock returned an invalid time");
  }
  return date;
};

export const writeJobClock = async (
  simulatedNow: Date | null,
): Promise<{ now: string; offsetMs: number }> => {
  const { data } = await jobsClient()
    .rpc("set_background_job_clock", {
      p_now: simulatedNow ? simulatedNow.toISOString() : null,
    })
    .throwOnError();
  return clockSchema.parse(data);
};
