import "server-only";

import { z } from "zod";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { registerCoreJobHandlers } from "@/server/jobs/coreHandlers";
import {
  getJobInWorkspaceRow,
  getJobRow,
  requestJobCancelRow,
} from "@/server/jobs/db";
import { enqueueJob } from "@/server/jobs/enqueue";
import { getJobExtensionBridge } from "@/server/jobs/extensionBridge";
import { getRegisteredJobHandler } from "@/server/jobs/registry";
import { resolveHandler } from "@/server/jobs/runner";
import {
  JOB_TYPE_PATTERN,
  type CallerJobView,
  type JobAccessContext,
  type JobActor,
  type JobHandler,
  type JobJson,
  type JobJsonObject,
  type JobStatusView,
} from "@/server/jobs/types";
import {
  parseServiceCaller,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";

/**
 * Jobs for a named caller (Pre-AI, item 20): status read, cancel and, for
 * the add-on, enqueue. Every read and cancel checks, at that moment:
 *
 * 1. the caller is valid and the job belongs to `caller.workspaceId`;
 * 2. the job's handler has an access rule (`canAccess`) and it allows this
 *    caller. Core jobs without a rule (conversion, room ZIP) are never
 *    readable here; they keep their own routes. An add-on job's rule is
 *    Core's requester rule (`jobRequesterCanAccess`) and then the add-on's
 *    own `canAccess`, wired in `src/extensions/jobBridge.ts`.
 *
 * The checks run again on every call, so a caller who lost access gets
 * nothing, whatever the job's state. A refusal looks like a missing job
 * (404), so an id from elsewhere reveals nothing.
 *
 * Add-on job types are found through the job bridge: the app layer must call
 * `installJobExtensionBridge()` before it calls these functions.
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const JOB_NOT_FOUND_MESSAGE = "Job not found.";

const jobNotFound = () => serviceNotFound(JOB_NOT_FOUND_MESSAGE);

/** The caller's view of a job: `viewProgress` applied, none when cancelled. */
export const toCallerJobView = (
  view: JobStatusView,
  handler?: JobHandler,
): CallerJobView => {
  const base: CallerJobView = {
    id: view.id,
    type: view.type,
    workspaceId: view.workspaceId,
    status: view.status,
    progress: null,
    attempts: view.attempts,
    maxAttempts: view.maxAttempts,
    steps: view.steps,
    lastErrorCode: view.lastErrorCode,
    cancelRequestedAt: view.cancelRequestedAt,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    finishedAt: view.finishedAt,
  };
  // A cancelled job delivers nothing, not even partial progress.
  if (view.status === "cancelled") return base;
  let progress: JobJson | null = view.progress;
  if (handler?.viewProgress) {
    try {
      progress = handler.viewProgress(view.progress, base);
    } catch (error) {
      console.error("[jobs] viewProgress failed", { jobId: view.id, error });
      progress = null;
    }
  }
  return { ...base, progress };
};

/**
 * Whether the user is a member of the workspace now: its owner
 * (`workspaces.created_by`) or a `workspace_members` row. Fails closed.
 */
export const userIsWorkspaceMember = async (
  userId: string,
  workspaceId: string,
): Promise<boolean> => {
  if (!UUID_PATTERN.test(userId) || !UUID_PATTERN.test(workspaceId)) {
    return false;
  }
  try {
    const supabase = createSupabaseServiceClient();
    const [workspace, membership] = await Promise.all([
      supabase
        .from("workspaces")
        .select("id")
        .eq("id", workspaceId)
        .eq("created_by", userId)
        .maybeSingle(),
      supabase
        .from("workspace_members")
        .select("user_id")
        .eq("workspace_id", workspaceId)
        .eq("user_id", userId)
        .maybeSingle(),
    ]);
    if (workspace.error || membership.error) {
      console.error("[jobs] membership check failed", {
        workspaceError: workspace.error,
        membershipError: membership.error,
      });
      return false;
    }
    return Boolean(workspace.data || membership.data);
  } catch (error) {
    console.error("[jobs] membership check failed", { error });
    return false;
  }
};

/**
 * Core's rule for a job a caller started (add-on jobs): the caller's user is
 * the user the job was enqueued for, and is still a member of the job's
 * workspace. The workspace itself was checked before.
 */
export const jobRequesterCanAccess = async (
  ctx: Pick<JobAccessContext, "actor" | "caller" | "job">,
): Promise<boolean> => {
  const requester = ctx.actor.userId?.toLowerCase();
  if (!requester || requester !== ctx.caller.userId.toLowerCase()) {
    return false;
  }
  if (ctx.job.workspaceId !== ctx.caller.workspaceId) return false;
  return userIsWorkspaceMember(ctx.caller.userId, ctx.caller.workspaceId);
};

/** The job actor for a caller's job: its audit actor plus the user. */
export const jobActorForCaller = (caller: ServiceCaller): JobActor => {
  switch (caller.actor.type) {
    case "member":
      return { type: "member", userId: caller.userId };
    case "key":
      return { type: "key", ref: caller.actor.ref, userId: caller.userId };
    case "agent":
      return { type: "agent", ref: caller.actor.ref, userId: caller.userId };
  }
};

export type AuthorizedJob = {
  caller: ServiceCaller;
  /** The stored state, with the raw progress. Never return it as it is. */
  status: JobStatusView;
  /** What the caller may see. */
  job: CallerJobView;
  handler: JobHandler;
  payload: unknown;
};

/**
 * Loads a job for a caller and runs every access check. For Core services
 * that serve a job's result themselves (for example a room inventory); they
 * must not return `status.progress` as it is. `type` refuses a job of
 * another type.
 */
export const authorizeJobForCaller = async (
  callerInput: ServiceCaller,
  jobId: string,
  options: { type?: string } = {},
): Promise<ServiceResult<{ authorized: AuthorizedJob }>> => {
  const parsedCaller = parseServiceCaller(callerInput);
  if (!parsedCaller.ok) return parsedCaller;
  const caller = parsedCaller.caller;
  if (typeof jobId !== "string" || !UUID_PATTERN.test(jobId)) {
    return jobNotFound();
  }

  let found: Awaited<ReturnType<typeof getJobInWorkspaceRow>>;
  try {
    found = await getJobInWorkspaceRow(jobId.toLowerCase(), caller.workspaceId);
  } catch (error) {
    console.error("[jobs] job read failed", { jobId, error });
    return serviceServerError();
  }
  if (!found) return jobNotFound();
  if (options.type !== undefined && found.view.type !== options.type) {
    return jobNotFound();
  }

  const handler = resolveHandler(found.view.type);
  if (!handler?.canAccess) return jobNotFound();
  const parsedPayload = handler.payloadSchema.safeParse(found.payload);
  if (!parsedPayload.success) return jobNotFound();

  const job = toCallerJobView(found.view);
  let allowed = false;
  try {
    allowed =
      (await handler.canAccess({
        job,
        actor: found.view.actor,
        payload: parsedPayload.data,
        caller,
      })) === true;
  } catch (error) {
    console.error("[jobs] job access rule failed", {
      jobId: found.view.id,
      type: found.view.type,
      error,
    });
    allowed = false;
  }
  if (!allowed) return jobNotFound();

  return serviceOk({
    authorized: {
      caller,
      status: found.view,
      job: toCallerJobView(found.view, handler),
      handler,
      payload: parsedPayload.data,
    },
  });
};

/**
 * A job's state for a caller: status, progress as the handler shows it, and
 * when a cancel was asked for. 404 when the job is missing, in another
 * workspace, has no access rule, or the rule refuses the caller.
 */
export const getJobForCaller = async (
  caller: ServiceCaller,
  jobId: string,
  options: { type?: string } = {},
): Promise<ServiceResult<{ job: CallerJobView }>> => {
  const result = await authorizeJobForCaller(caller, jobId, options);
  if (!result.ok) return result;
  return serviceOk({ job: result.authorized.job });
};

/**
 * Cancels a job for a caller after the same checks as `getJobForCaller`.
 * A waiting job is cancelled at once; a running one stops when its current
 * step returns (the answer shows `running` with `cancelRequestedAt` set). A
 * finished job is returned unchanged. The handler's `onCancelled` cleanup
 * and the `job.cancelled` hook run in the job runner's next tick.
 */
export const cancelJobForCaller = async (
  caller: ServiceCaller,
  jobId: string,
  options: { type?: string } = {},
): Promise<ServiceResult<{ job: CallerJobView }>> => {
  const result = await authorizeJobForCaller(caller, jobId, options);
  if (!result.ok) return result;
  const { authorized } = result;

  let updated: JobStatusView | null;
  try {
    updated = await requestJobCancelRow(
      authorized.status.id,
      authorized.caller.workspaceId,
    );
  } catch (error) {
    console.error("[jobs] cancel failed", { jobId, error });
    return serviceServerError();
  }
  if (!updated) return jobNotFound();
  return serviceOk({ job: toCallerJobView(updated, authorized.handler) });
};

// ---------------------------------------------------------------------------
// Enqueue for the add-on
// ---------------------------------------------------------------------------

/** Room for the `<workspaceId>:<userId>:` prefix within 512 characters. */
const MAX_CALLER_IDEMPOTENCY_KEY_LENGTH = 400;
/** The payload check of `background_jobs` (64 KiB of JSON text). */
const MAX_PAYLOAD_BYTES = 65_536;

const extensionEnqueueInputSchema = z
  .object({
    type: z.string().regex(JOB_TYPE_PATTERN),
    payload: z.record(z.string(), z.unknown()),
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(MAX_CALLER_IDEMPOTENCY_KEY_LENGTH),
    maxAttempts: z.number().int().min(1).max(50).optional(),
    runAfter: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export type ExtensionEnqueueJobInput = {
  /** One of the add-on's own `jobHandlers` types. */
  type: string;
  payload: JobJsonObject;
  /** With `type`, identifies the caller's job: the same key, the same job. */
  idempotencyKey: string;
  maxAttempts?: number;
  /** ISO timestamp; the job waits until then. */
  runAfter?: string;
};

/** Plain JSON only: what survives a JSON round trip. */
const toJsonObject = (value: Record<string, unknown>): JobJsonObject | null => {
  try {
    const text = JSON.stringify(value);
    if (new TextEncoder().encode(text).byteLength > MAX_PAYLOAD_BYTES) {
      return null;
    }
    return JSON.parse(text) as JobJsonObject;
  } catch {
    return null;
  }
};

/**
 * Enqueues one of the add-on's own job types for a caller (the `jobs.enqueue`
 * host member). The job runs in `caller.workspaceId` with the caller's actor
 * and user, so only that user (still a member) and the add-on's own
 * `canAccess` can read or cancel it. Core types are refused. The key is
 * kept apart per workspace and user, so two callers never share a job.
 */
export const enqueueExtensionJobForCaller = async (
  callerInput: ServiceCaller,
  input: ExtensionEnqueueJobInput,
): Promise<ServiceResult<{ job: CallerJobView; created: boolean }>> => {
  const parsedCaller = parseServiceCaller(callerInput);
  if (!parsedCaller.ok) return parsedCaller;
  const caller = parsedCaller.caller;

  const parsed = extensionEnqueueInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("The job is not valid.");
  const { type, idempotencyKey, maxAttempts, runAfter } = parsed.data;

  registerCoreJobHandlers();
  if (getRegisteredJobHandler(type)) {
    return serviceInvalidInput("Core job types cannot be enqueued here.");
  }
  let handler: JobHandler | undefined;
  try {
    handler = getJobExtensionBridge()?.lookupHandler(type);
  } catch (error) {
    console.error("[jobs] add-on handler lookup failed", { type, error });
    handler = undefined;
  }
  if (!handler) {
    return serviceFailure(
      400,
      "UNKNOWN_JOB_TYPE",
      "The add-on has no handler for this job type.",
    );
  }

  const payload = toJsonObject(parsed.data.payload);
  if (!payload) {
    return serviceFailure(
      413,
      "PAYLOAD_TOO_LARGE",
      "The job payload must be plain JSON of at most 64 KiB.",
    );
  }

  if (!backgroundJobsEnabled()) {
    return serviceFailure(
      503,
      "SERVICE_UNAVAILABLE",
      "Background jobs are switched off.",
    );
  }
  if (!(await userIsWorkspaceMember(caller.userId, caller.workspaceId))) {
    return serviceForbidden();
  }

  try {
    const result = await enqueueJob({
      type,
      workspaceId: caller.workspaceId,
      payload,
      actor: jobActorForCaller(caller),
      idempotencyKey: `${caller.workspaceId}:${caller.userId}:${idempotencyKey}`,
      maxAttempts,
      runAfter: runAfter ? new Date(runAfter) : undefined,
    });
    const view = await getJobRow(result.id);
    if (!view) return serviceServerError();
    return serviceOk({
      job: toCallerJobView(view, handler),
      created: result.created,
    });
  } catch (error) {
    console.error("[jobs] add-on enqueue failed", { type, error });
    return serviceServerError();
  }
};
