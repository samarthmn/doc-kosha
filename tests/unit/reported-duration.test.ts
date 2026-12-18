import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  clampReportedDurationMs,
  DWELL_REPORT_INTERVAL_MS,
  MAX_REPORTED_DURATION_MS,
  MEDIA_SECTION_SECONDS,
  mediaSectionDurationMs,
} from "@/lib/analytics/reportedDuration";

const readSource = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

test("one report adds at most 60 seconds", () => {
  assert.equal(MAX_REPORTED_DURATION_MS, 60_000);
});

test("durations within the cap are kept as reported", () => {
  assert.equal(clampReportedDurationMs(5_000), 5_000);
  assert.equal(clampReportedDurationMs(60_000), 60_000);
  assert.equal(clampReportedDurationMs(0), 0);
});

test("an hour-long report counts as 60 seconds", () => {
  assert.equal(clampReportedDurationMs(3_600_000), 60_000);
});

test("negative, fractional or non-finite durations never add more than the cap", () => {
  assert.equal(clampReportedDurationMs(-1), 0);
  assert.equal(clampReportedDurationMs(Number.NaN), 0);
  assert.equal(clampReportedDurationMs(Number.NEGATIVE_INFINITY), 0);
  assert.equal(clampReportedDurationMs(Number.POSITIVE_INFINITY), 60_000);
  assert.equal(clampReportedDurationMs(1_234.9), 1_234);
});

test("the events route clamps the duration of every recorded page_view and section_time", () => {
  const routeSource = readSource("src/app/api/public/events/handler.ts");
  const handler = routeSource.slice(
    routeSource.indexOf("async function handleEvent("),
    routeSource.indexOf("async function handleFeedback("),
  );

  assert.match(
    handler,
    /const durationMs = clampReportedDurationMs\(payload\.durationMs \?\? 0\);/,
  );
  assert.match(handler, /p_duration_ms: durationMs,/);
});

test("PDF and image dwell reports are sent well inside the cap", () => {
  assert.ok(DWELL_REPORT_INTERVAL_MS > 0);
  assert.ok(DWELL_REPORT_INTERVAL_MS < MAX_REPORTED_DURATION_MS);
  assert.match(
    readSource("src/components/documents/Viewer.tsx"),
    /window\.setInterval\([\s\S]*?\}, DWELL_REPORT_INTERVAL_MS\);/,
  );
  assert.match(
    readSource("src/components/documents/renderers/ImageViewer.tsx"),
    /window\.setInterval\([\s\S]*?DWELL_REPORT_INTERVAL_MS\);/,
  );
});

test("video and audio report play time at least every 30 seconds, never above the cap", () => {
  const sectionMs = MEDIA_SECTION_SECONDS * 1_000;
  assert.ok(sectionMs <= 30_000);
  assert.ok(sectionMs < MAX_REPORTED_DURATION_MS);

  // However long the gap since the section started (a paused tab, a sleeping
  // laptop), one media report never exceeds one section of play.
  assert.equal(mediaSectionDurationMs(0, 3_600_000), sectionMs);
  assert.equal(mediaSectionDurationMs(10_000, 12_500), 2_500);
  assert.equal(mediaSectionDurationMs(10_000, 9_000), 0);

  for (const viewer of ["VideoViewer.tsx", "AudioViewer.tsx"]) {
    const source = readSource(`src/components/documents/renderers/${viewer}`);
    assert.match(
      source,
      /const elapsed = mediaSectionDurationMs\(\s*bucketStartTs\.current,\s*Date\.now\(\),?\s*\);/,
      viewer,
    );
    assert.doesNotMatch(source, /Math\.min\(5000/, viewer);
  }
});
