import { clientEnv } from "@/lib/env";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";

/**
 * Local development has no cron job and no deployed `lifecycle-email-worker`,
 * so the dev server ticks background jobs itself, like the local lifecycle
 * email processor. Only when NEXT_PUBLIC_APP_ENV=local. With background jobs
 * off it only finishes the clean-ups of deleted workspaces, which the
 * lifecycle call does on a deployment. Under Playwright (PLAYWRIGHT=true) it
 * stays off so tests drive each tick through POST /api/internal/jobs/process.
 *
 * Start it from `src/instrumentation.ts` only, never while a page renders:
 * React remembers the GET requests of a render, and a timer started inside one
 * keeps that memory for as long as the server runs. A job that reads its own
 * record again then gets the first copy, saves over an old version and
 * retries for ever.
 */

const LOCAL_TICK_INTERVAL_MS = 10_000;
const LOCAL_TICK_BUDGET_MS = 5_000;

type LocalJobTicker = { timer: NodeJS.Timeout | null; inFlight: boolean };

type GlobalWithJobTicker = typeof globalThis & {
  __dockoshaLocalJobTicker?: LocalJobTicker;
};

/**
 * `installBridge` runs before every tick, so add-on jobs find their handlers
 * (`src/server` may not import `src/extensions` itself).
 */
export const startLocalJobTicker = (
  installBridge: () => Promise<void>,
): void => {
  if (clientEnv.NEXT_PUBLIC_APP_ENV !== "local") return;
  if (process.env.PLAYWRIGHT === "true") return;

  const globalWithTicker = globalThis as GlobalWithJobTicker;
  if (globalWithTicker.__dockoshaLocalJobTicker?.timer) return;

  const state: LocalJobTicker = { timer: null, inFlight: false };
  const tick = async (): Promise<void> => {
    if (state.inFlight) return;
    state.inFlight = true;
    try {
      await installBridge();
      const { processDueJobs, processWorkspaceCleanupJobs } =
        await import("@/server/jobs");
      await processWorkspaceCleanupJobs({ budgetMs: LOCAL_TICK_BUDGET_MS });
      if (!backgroundJobsEnabled()) return;
      const result = await processDueJobs({ budgetMs: LOCAL_TICK_BUDGET_MS });
      if (result.claimed > 0) console.info("[jobs] local tick", result);
    } catch (error) {
      console.error("[jobs] local tick failed", error);
    } finally {
      state.inFlight = false;
    }
  };

  state.timer = setInterval(() => void tick(), LOCAL_TICK_INTERVAL_MS);
  if (typeof state.timer.unref === "function") state.timer.unref();
  globalWithTicker.__dockoshaLocalJobTicker = state;
};
