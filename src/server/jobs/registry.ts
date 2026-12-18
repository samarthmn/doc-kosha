import type { AnyJobType, JobHandler, JobJson } from "@/server/jobs/types";
import { JOB_TYPE_PATTERN } from "@/server/jobs/types";

/** Core handlers, by job type. Add-on handlers come from the extension seam. */
const handlers = new Map<string, JobHandler>();

/**
 * Registers a core job handler. Registering the same type twice replaces the
 * first handler (module reloads in development do this).
 */
export const registerJobHandler = <Payload, Progress extends JobJson>(
  handler: JobHandler<Payload, Progress>,
): void => {
  if (!JOB_TYPE_PATTERN.test(handler.type)) {
    throw new Error(`Invalid job type: ${handler.type}`);
  }
  handlers.set(handler.type, handler as unknown as JobHandler);
};

export const getRegisteredJobHandler = (
  type: AnyJobType,
): JobHandler | undefined => handlers.get(type);

export const registeredJobHandlers = (): readonly JobHandler[] =>
  Array.from(handlers.values());
