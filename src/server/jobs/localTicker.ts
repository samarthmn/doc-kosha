import { clientEnv } from "@/lib/env";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";

/**
 * Local development has no cron job and no deployed `lifecycle-email-worker`,
 * so the dev server ticks background jobs itself, like the local lifecycle
 * email processor. Only when NEXT_PUBLIC_APP_ENV=local and background jobs
 * are on. Under Playwright (PLAYWRIGHT=true) it stays off so tests drive each
 * tick through POST /api/internal/jobs/process.
 */

const LOCAL_TICK_INTERVAL_MS = 10_000;
const LOCAL_TICK_BUDGET_MS = 5_000;

type LocalJobTicker = { timer: NodeJS.Timeout | null; inFlight: boolean };

type GlobalWithJobTicker = typeof globalThis & {
  __dockoshaLocalJobTicker?: LocalJobTicker;
};

export const startLocalJobTicker = (): void => {
  if (clientEnv.NEXT_PUBLIC_APP_ENV !== "local") return;
  if (process.env.PLAYWRIGHT === "true") return;
  if (!backgroundJobsEnabled()) return;

  const globalWithTicker = globalThis as GlobalWithJobTicker;
  if (globalWithTicker.__dockoshaLocalJobTicker?.timer) return;

  const state: LocalJobTicker = { timer: null, inFlight: false };
  const tick = async (): Promise<void> => {
    if (state.inFlight) return;
    state.inFlight = true;
    try {
      const { processDueJobs } = await import("@/server/jobs");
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
