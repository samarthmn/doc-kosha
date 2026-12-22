import "server-only";

import type {
  ExtensionJobContext,
  ExtensionJobHandler,
} from "@dockosha/extension-api";
import { z } from "zod";
import { jobRequesterCanAccess } from "@/server/jobs/access";
import {
  setJobExtensionBridge,
  type JobCancelledEvent,
  type JobDeadEvent,
  type JobExtensionBridge,
} from "@/server/jobs/extensionBridge";
import type { JobHandler, JobJson, JobStepResult } from "@/server/jobs/types";
import { processLogger } from "@/server/processLogger";
import {
  getExtensionBackgroundHost,
  getExtensionJobHandler,
  runExtensionHook,
} from "./server";

/**
 * Connects the job runner (`src/server/jobs`) to the add-on seam: add-on job
 * handlers for types Core does not handle (with their `onCancelled` cleanup
 * and `canAccess` rule), and the `job.dead` and `job.cancelled` hooks. Every
 * place that runs jobs, or reads or cancels them for a caller, installs it
 * first. Without an add-on both sides find nothing and do nothing.
 */

const ExtensionStepResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("continue"), progress: z.unknown() }),
  z.object({ kind: z.literal("done"), progress: z.unknown().optional() }),
  z.object({ kind: z.literal("retry"), code: z.string() }),
  z.object({ kind: z.literal("fail"), code: z.string() }),
]);

/** Progress the job row can store: plain JSON, nothing else. */
const toJobJson = (value: unknown): JobJson =>
  value === undefined ? null : (JSON.parse(JSON.stringify(value)) as JobJson);

const crashed: JobStepResult = { kind: "retry", code: "handler_crashed" };

/** The runner's handler shape around an add-on's handler. */
const adaptExtensionJobHandler = (
  type: string,
  extension: ExtensionJobHandler,
): JobHandler => ({
  type,
  // The add-on validates its own payload.
  payloadSchema: z.unknown(),
  runStep: async (ctx) => {
    const host = getExtensionBackgroundHost();
    if (!host) return crashed;
    const context: ExtensionJobContext = {
      jobId: ctx.job.id,
      type: ctx.job.type,
      workspaceId: ctx.job.workspaceId,
      payload: ctx.payload,
      progress: ctx.progress,
      attempt: ctx.job.attempts,
      actor: { ...ctx.job.actor },
      deadline: ctx.deadlineAt,
      host,
    };
    const parsed = ExtensionStepResultSchema.safeParse(
      await extension.runStep(context),
    );
    if (!parsed.success) {
      processLogger.error("[jobs] add-on job returned an invalid result", {
        jobId: ctx.job.id,
        type: ctx.job.type,
      });
      return crashed;
    }
    const result = parsed.data;
    // Codes are checked by the runner like a core handler's.
    if (result.kind === "retry" || result.kind === "fail") return result;
    try {
      if (result.kind === "continue") {
        return { kind: "continue", progress: toJobJson(result.progress) };
      }
      return result.progress === undefined
        ? { kind: "done" }
        : { kind: "done", progress: toJobJson(result.progress) };
    } catch {
      processLogger.error("[jobs] add-on job progress is not JSON", {
        jobId: ctx.job.id,
        type: ctx.job.type,
      });
      return crashed;
    }
  },
  // Cleanup after a cancel. The runner logs a throw and bounds the time.
  onCancelled: extension.onCancelled
    ? async (ctx) => {
        const host = getExtensionBackgroundHost();
        if (!host || !extension.onCancelled) return;
        await extension.onCancelled({
          jobId: ctx.job.id,
          type: ctx.job.type,
          workspaceId: ctx.job.workspaceId,
          payload: ctx.payload,
          progress: ctx.progress,
          actor: { ...ctx.job.actor },
          host,
        });
      }
    : undefined,
  // Core's requester rule first, then the add-on's own check, if any.
  // False or a throw refuses (the caller of canAccess catches throws).
  canAccess: async (ctx) => {
    if (!(await jobRequesterCanAccess(ctx))) return false;
    if (!extension.canAccess) return true;
    const host = getExtensionBackgroundHost();
    if (!host) return false;
    return (
      (await extension.canAccess({
        job: { ...ctx.job },
        payload: ctx.payload,
        caller: {
          workspaceId: ctx.caller.workspaceId,
          userId: ctx.caller.userId,
          actor: { ...ctx.caller.actor },
          ...(ctx.caller.capabilities
            ? { capabilities: { ...ctx.caller.capabilities } }
            : {}),
        },
        host,
      })) === true
    );
  },
});

const extensionJobBridge: JobExtensionBridge = {
  lookupHandler: (type) => {
    const extension = getExtensionJobHandler(type);
    return extension ? adaptExtensionJobHandler(type, extension) : undefined;
  },
  // runExtensionHook never throws. The hook gets no payload and no raw error.
  onDead: (event: JobDeadEvent) =>
    runExtensionHook("job.dead", {
      jobId: event.jobId,
      type: event.type,
      workspaceId: event.workspaceId,
      lastErrorCode: event.errorCode,
      attempts: event.attempts,
    }),
  // Runs once a cancelled job's cleanup ran. No payload.
  onCancelled: (event: JobCancelledEvent) =>
    runExtensionHook("job.cancelled", {
      jobId: event.jobId,
      type: event.type,
      workspaceId: event.workspaceId,
      attempts: event.attempts,
    }),
};

/** Lets the job runner reach the add-on. Safe to call on every request. */
export const installJobExtensionBridge = (): void => {
  setJobExtensionBridge(extensionJobBridge);
};
