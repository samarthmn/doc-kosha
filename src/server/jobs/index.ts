/**
 * Background jobs: typed handlers that run one step at a time inside a time
 * budget, save progress, retry with back-off and end in a dead list.
 * See docs/architecture.md, "Background jobs".
 */
export {
  BackgroundJobsDisabledError,
  enqueueJob,
  getJobStatus,
  makeJobDueNow,
} from "@/server/jobs/enqueue";
export { decideJobControlAccess } from "@/server/jobs/controlAccess";
export { registerJobHandler } from "@/server/jobs/registry";
export {
  onJobDead,
  processDueJobs,
  resolveHandler,
  JOB_PROCESS_MAX_BUDGET_MS,
  type JobDeadEvent,
} from "@/server/jobs/runner";
export { listDeadJobs } from "@/server/jobs/deadList";
export { jobsNow, setSimulatedJobDate } from "@/server/jobs/clock";
export { safeReasonFor, viewerReasonFor } from "@/server/jobs/safeReasons";
export type * from "@/server/jobs/types";
