import { readJobClock, writeJobClock } from "@/server/jobs/db";

/**
 * Job time. It equals real time except on staging, where an operator may move
 * it forward (`POST /api/internal/jobs/control`) to test retry back-off and
 * expiry without waiting. Retry times, leases and run-after times all use it.
 * Step time budgets always use real time.
 */
export const jobsNow = (): Promise<Date> => readJobClock();

/**
 * Sets the simulated date (must lie in the future) or, with null, returns job
 * time to real time. Callers must check that the deployment is staging.
 */
export const setSimulatedJobDate = (
  simulatedNow: Date | null,
): Promise<{ now: string; offsetMs: number }> => writeJobClock(simulatedNow);
