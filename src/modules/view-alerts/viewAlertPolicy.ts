import { getDeploymentEnv } from "@/lib/deployment";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
export const VIEW_ALERT_HOUR_MS = 60 * MINUTE_MS;
export const VIEW_ALERT_DAY_MS = 24 * VIEW_ALERT_HOUR_MS;

/** A visit counts as finished after this long without activity. */
const DEFAULT_VIEW_ALERT_QUIET_MS = 2 * MINUTE_MS;
/** A visit still active after this long is alerted anyway. */
const VIEW_ALERT_MAX_VISIT_MS = 4 * VIEW_ALERT_HOUR_MS;
/** At most one alert per viewer per link in this window. */
const VIEW_ALERT_VIEWER_WINDOW_MS = VIEW_ALERT_HOUR_MS;
/** Today's per-link caps, carried over from the browser-triggered alert. */
const VIEW_ALERT_LINK_HOUR_LIMIT = 50;
const VIEW_ALERT_LINK_DAY_LIMIT = 200;

type ViewAlertSkipReason =
  "toggle_off" | "viewer_limit" | "link_hour_limit" | "link_day_limit";

type ViewAlertDecision = "send" | "defer" | { skip: ViewAlertSkipReason };

export type ViewAlertDecisionInput = {
  now: Date;
  startedAt: Date;
  lastSeenAt: Date;
  quietMs: number;
  /** The link's Email notifications toggle, read at send time. */
  emailNotify: boolean;
  /** When this viewer was last alerted on this link (another visit). */
  lastAlertForViewerAt: Date | null;
  linkAlertsLastHour: number;
  linkAlertsLastDay: number;
};

/**
 * Decides what to do with a queued view alert. The toggle wins first; then a
 * visit still in progress waits (unless it has run for four hours); the limits
 * apply only once the alert would actually go out.
 */
export const decideViewAlert = (
  input: ViewAlertDecisionInput,
): ViewAlertDecision => {
  if (!input.emailNotify) {
    return { skip: "toggle_off" };
  }

  const now = input.now.getTime();
  const stillActive = now - input.lastSeenAt.getTime() < input.quietMs;
  const runningTooLong =
    now - input.startedAt.getTime() >= VIEW_ALERT_MAX_VISIT_MS;
  if (stillActive && !runningTooLong) {
    return "defer";
  }

  if (
    input.lastAlertForViewerAt &&
    now - input.lastAlertForViewerAt.getTime() < VIEW_ALERT_VIEWER_WINDOW_MS
  ) {
    return { skip: "viewer_limit" };
  }
  if (input.linkAlertsLastHour >= VIEW_ALERT_LINK_HOUR_LIMIT) {
    return { skip: "link_hour_limit" };
  }
  if (input.linkAlertsLastDay >= VIEW_ALERT_LINK_DAY_LIMIT) {
    return { skip: "link_day_limit" };
  }
  return "send";
};

/**
 * The quiet period. `VIEW_ALERT_QUIET_MS` (whole milliseconds, at most two
 * minutes) shortens it for local tests and is ignored on every hosted
 * deployment, whatever else is set.
 */
export const getViewAlertQuietMs = (): number => {
  if (getDeploymentEnv() !== "local") {
    return DEFAULT_VIEW_ALERT_QUIET_MS;
  }
  const raw = process.env.VIEW_ALERT_QUIET_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return DEFAULT_VIEW_ALERT_QUIET_MS;
  }
  const value = Number(raw);
  return value <= DEFAULT_VIEW_ALERT_QUIET_MS
    ? value
    : DEFAULT_VIEW_ALERT_QUIET_MS;
};
