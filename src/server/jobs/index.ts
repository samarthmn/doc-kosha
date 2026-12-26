/**
 * Background jobs: typed handlers that run one step at a time inside a time
 * budget, save progress, retry with back-off, can be cancelled (with a
 * cleanup) and end in a dead list. Callers read and cancel jobs through
 * `access.ts`, which checks the workspace and the job's access rule.
 * See docs/architecture.md, "Background jobs".
 */
export {
  BackgroundJobsDisabledError,
  enqueueJob,
  getJobStatus,
  makeJobDueNow,
} from "@/server/jobs/enqueue";
export {
  authorizeJobForCaller,
  cancelJobForCaller,
  enqueueExtensionJobForCaller,
  getJobForCaller,
  jobActorForCaller,
  jobRequesterCanAccess,
  toCallerJobView,
  userIsWorkspaceMember,
  type AuthorizedJob,
  type ExtensionEnqueueJobInput,
} from "@/server/jobs/access";
export { decideJobControlAccess } from "@/server/jobs/controlAccess";
export { registerJobHandler } from "@/server/jobs/registry";
export {
  onJobDead,
  processDueJobs,
  processWorkspaceCleanupJobs,
  resolveHandler,
  JOB_PROCESS_MAX_BUDGET_MS,
  type JobCancelledEvent,
  type JobDeadEvent,
  type WorkspaceCleanupResult,
} from "@/server/jobs/runner";
export { listDeadJobs } from "@/server/jobs/deadList";
export { jobsNow, setSimulatedJobDate } from "@/server/jobs/clock";
export { safeReasonFor, viewerReasonFor } from "@/server/jobs/safeReasons";
export type * from "@/server/jobs/types";
