import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  countedActivityEnd,
  IDLE_LIMIT_MS,
  isActivityCounting,
} from "@/hooks/usePageActivity";

const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);
const SECOND = 1_000;

const readSource = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

test("PDF and image time stops counting after 2 minutes without input", () => {
  assert.equal(IDLE_LIMIT_MS, 120_000);
});

test("input 119 seconds ago still counts", () => {
  assert.equal(
    isActivityCounting({
      visible: true,
      focused: true,
      lastInputAt: NOW - 119 * SECOND,
      now: NOW,
    }),
    true,
  );
});

test("input 121 seconds ago no longer counts", () => {
  assert.equal(
    isActivityCounting({
      visible: true,
      focused: true,
      lastInputAt: NOW - 121 * SECOND,
      now: NOW,
    }),
    false,
  );
});

test("a hidden or unfocused tab never counts, even right after input", () => {
  for (const [visible, focused] of [
    [false, true],
    [true, false],
    [false, false],
  ] as const) {
    assert.equal(
      isActivityCounting({ visible, focused, lastInputAt: NOW, now: NOW }),
      false,
      `visible=${visible} focused=${focused}`,
    );
  }
});

test("new input counts again after the tab went idle", () => {
  const lastInputAt = NOW - 10 * 60 * SECOND;
  assert.equal(
    isActivityCounting({ visible: true, focused: true, lastInputAt, now: NOW }),
    false,
  );
  assert.equal(
    isActivityCounting({
      visible: true,
      focused: true,
      lastInputAt: NOW,
      now: NOW + SECOND,
    }),
    true,
  );
});

test("dwell never counts past the idle limit, even when a timer runs late", () => {
  assert.equal(
    countedActivityEnd({ lastInputAt: NOW - 30 * SECOND, now: NOW }),
    NOW,
  );
  // A laptop that slept for an hour with the viewer open: only the two
  // minutes after the last input can count.
  const lastInputAt = NOW - 60 * 60 * SECOND;
  assert.equal(
    countedActivityEnd({ lastInputAt, now: NOW }),
    lastInputAt + IDLE_LIMIT_MS,
  );
});

test("the PDF and image viewers end every dwell segment at the idle deadline", () => {
  const pdfViewer = readSource("src/components/documents/Viewer.tsx");
  assert.match(
    pdfViewer,
    /const dwell = countedUntil\(Date\.now\(\)\) - startedAt;/,
  );

  const imageViewer = readSource(
    "src/components/documents/renderers/ImageViewer.tsx",
  );
  assert.match(
    imageViewer,
    /const segmentMs = countedUntil\(Date\.now\(\)\) - startedAt;/,
  );

  for (const source of [pdfViewer, imageViewer]) {
    assert.match(
      source,
      /const \{ isActive: isPageActive, countedUntil \} = usePageActivity\(\);/,
    );
  }
});
