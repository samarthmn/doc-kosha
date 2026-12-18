import { listDeadJobRows } from "@/server/jobs/db";
import { safeReasonFor } from "@/server/jobs/safeReasons";
import type { DeadJobView } from "@/server/jobs/types";

/**
 * The dead list, newest first: what failed, how often, the safe reason and
 * how far it got. The query itself returns no payload, actor or raw error.
 * A dead job stays until someone removes it; nothing retries it by itself.
 */
export const listDeadJobs = async (options: {
  limit: number;
  type?: string;
}): Promise<DeadJobView[]> => {
  const rows = await listDeadJobRows(options);
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    workspaceId: row.workspace_id,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    steps: row.steps,
    errorCode: row.last_error_code,
    safeReason: safeReasonFor(row.last_error_code),
    progress: row.progress,
    createdAt: row.created_at,
    lastRunAt: row.last_run_at,
    deadAt: row.finished_at,
  }));
};
