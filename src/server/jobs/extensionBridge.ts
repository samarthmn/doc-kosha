import type { JobHandler } from "@/server/jobs/types";

/**
 * The job runner's one link to the add-on seam. `src/server` may not import
 * `src/extensions` (that module imports `src/server`), so the app layer
 * installs the bridge (`src/extensions/jobBridge.ts`) before it runs jobs.
 * Without a bridge, or without an add-on, the runner uses Core handlers only
 * and a dead or cancelled job reaches no add-on hook. A caller's status read
 * or cancel of an add-on job (`src/server/jobs/access.ts`) also needs the
 * bridge: without it the add-on's handler, and so its access rule, is not
 * found and the job is refused.
 */

/** What the `job.dead` hook and the server log receive. No payload. */
export type JobDeadEvent = {
  jobId: string;
  type: string;
  workspaceId: string | null;
  attempts: number;
  errorCode: string;
  safeReason: string;
};

/** What the `job.cancelled` hook and the server log receive. No payload. */
export type JobCancelledEvent = {
  jobId: string;
  type: string;
  workspaceId: string | null;
  attempts: number;
};

export type JobExtensionBridge = {
  /** The add-on's handler for a type Core does not handle, if any. */
  lookupHandler: (type: string) => JobHandler | undefined;
  /** Runs the add-on's `job.dead` hook. Must not throw. */
  onDead: (event: JobDeadEvent) => Promise<void>;
  /**
   * Runs the add-on's `job.cancelled` hook once a cancelled job's cleanup
   * ran. Must not throw.
   */
  onCancelled?: (event: JobCancelledEvent) => Promise<void>;
};

// Kept on globalThis so every server bundle (routes, the local ticker) sees
// the bridge whichever copy of this module it loaded.
type GlobalWithJobBridge = typeof globalThis & {
  __dockoshaJobExtensionBridge?: JobExtensionBridge | null;
};

export const setJobExtensionBridge = (
  bridge: JobExtensionBridge | null,
): void => {
  (globalThis as GlobalWithJobBridge).__dockoshaJobExtensionBridge = bridge;
};

export const getJobExtensionBridge = (): JobExtensionBridge | null =>
  (globalThis as GlobalWithJobBridge).__dockoshaJobExtensionBridge ?? null;
