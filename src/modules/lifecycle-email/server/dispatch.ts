import { z } from "zod";
import type { LifecycleEmailJobRecord } from "./types";
type Result = "sent" | "skipped" | "deferred";

/**
 * Lifecycle emails that another module delivers. Modules never import each
 * other, so the app passes these in (src/app/api/internal/lifecycle/handlers.ts)
 * to the process route and the local processor. To add one: add its key to
 * LifecycleEmailKey and the job schema in service.ts, add its handler here,
 * dispatch its payload below, and wire the handler in that file.
 */
export type LifecycleModuleHandlers = {
  viewAlert: (visitId: string) => Promise<Result>;
  feedbackReceived: (feedbackId: string) => Promise<Result>;
};

export async function dispatchLifecycleJob(
  job: LifecycleEmailJobRecord,
  handlers: LifecycleModuleHandlers & {
    loginSession: (userId: string, sessionId: string) => Promise<Result>;
    workspace: (job: LifecycleEmailJobRecord) => Promise<Result>;
  },
): Promise<Result> {
  if (job.email_key === "login-session") {
    if (!job.user_id) return "skipped";
    const payload = z
      .object({ sessionId: z.string().uuid() })
      .parse(job.payload);
    return handlers.loginSession(job.user_id, payload.sessionId);
  }
  if (job.email_key === "view-alert") {
    const payload = z.object({ visitId: z.string().uuid() }).parse(job.payload);
    return handlers.viewAlert(payload.visitId);
  }
  if (job.email_key === "feedback-received") {
    const payload = z
      .object({ feedbackId: z.string().uuid() })
      .parse(job.payload);
    return handlers.feedbackReceived(payload.feedbackId);
  }
  return handlers.workspace(job);
}
