// Reading-time reports (DK-15, Q19). The server adds at most a minute per
// page_view or section_time report. Viewers report far more often than that,
// so honest time is never cut, while an inflated report (a laptop that slept
// with the viewer open, a forged request) adds at most a minute.

/** The most one page_view or section_time report adds. */
export const MAX_REPORTED_DURATION_MS = 60_000;

/** PDF pages and images report their dwell this often while it counts. */
export const DWELL_REPORT_INTERVAL_MS = 10_000;

/** Video and audio report play time per section of this many seconds. */
export const MEDIA_SECTION_SECONDS = 5;

const MEDIA_SECTION_MS = MEDIA_SECTION_SECONDS * 1_000;

/** Whole milliseconds between 0 and the per-report cap. */
export const clampReportedDurationMs = (ms: number): number => {
  if (Number.isNaN(ms) || ms <= 0) return 0;
  if (ms >= MAX_REPORTED_DURATION_MS) return MAX_REPORTED_DURATION_MS;
  return Math.floor(ms);
};

/** Play time to report for one media section: never more than the section. */
export const mediaSectionDurationMs = (
  startedAt: number,
  now: number,
): number => Math.min(MEDIA_SECTION_MS, Math.max(0, now - startedAt));
