"use client";

import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ShieldWarning } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";
import { usePublicMessages } from "@/modules/public-links/PublicMessagesContext";

/**
 * The on-screen watermark for images and video (DK-13). It tiles the link's
 * watermark lines diagonally over its box. The box is the image's zoom
 * wrapper or the video.js player element, so zoom and the player's
 * fullscreen carry the mark with the file. It reports through `onDrawn`
 * whether the mark is on screen; the gate shows the file only after `true`.
 */

export const ON_SCREEN_WATERMARK_MAX_STAMPS = 240;
export const ON_SCREEN_WATERMARK_ROTATION_DEG = -30;

const MIN_FONT_SIZE_PX = 11;
const MAX_FONT_SIZE_PX = 24;
const LINE_HEIGHT = 1.3;
// A wide average glyph, so neighbouring stamps never run into each other.
const CHARACTER_WIDTH_EM = 0.62;
const MAX_MEASURED_CHARACTERS = 48;

export type OnScreenWatermarkStamp = { key: string; x: number; y: number };

export type OnScreenWatermarkLayout = {
  lines: string[];
  fontSizePx: number;
  lineHeightPx: number;
  rotationDeg: number;
  /** Side of the rotated square of stamps; it reaches past the box's corners. */
  squareSize: number;
  offsetX: number;
  offsetY: number;
  stepX: number;
  stepY: number;
  /** Stamp centres inside the square, before it is rotated. */
  stamps: OnScreenWatermarkStamp[];
};

/**
 * Stamps for a box of `width` by `height` CSS pixels, before any zoom (the
 * zoom transform scales the box and its stamps together). Null when the box
 * has no size or there is nothing to write.
 */
export const layoutOnScreenWatermark = ({
  width,
  height,
  lines,
}: {
  width: number;
  height: number;
  lines: readonly string[];
}): OnScreenWatermarkLayout | null => {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  const text = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (text.length === 0) return null;

  const fontSizePx = Math.min(
    MAX_FONT_SIZE_PX,
    Math.max(MIN_FONT_SIZE_PX, Math.round(Math.min(width, height) / 16)),
  );
  const lineHeightPx = Math.round(fontSizePx * LINE_HEIGHT);
  // Any rotation of a square this size, centred on the box, covers the box.
  const squareSize = Math.ceil(Math.hypot(width, height)) + 2;
  const longest = Math.min(
    MAX_MEASURED_CHARACTERS,
    Math.max(...text.map((line) => line.length)),
  );
  const stampWidth = Math.min(
    squareSize,
    Math.ceil(longest * fontSizePx * CHARACTER_WIDTH_EM),
  );
  const stampHeight = lineHeightPx * text.length;

  let stepX = stampWidth + fontSizePx * 3;
  let stepY = stampHeight + fontSizePx * 2;
  const countFor = (step: number) => Math.ceil(squareSize / step) + 1;
  // Very large boxes (a 4K fullscreen) spread the stamps out instead of
  // adding more of them.
  while (countFor(stepX) * countFor(stepY) > ON_SCREEN_WATERMARK_MAX_STAMPS) {
    stepX *= 1.1;
    stepY *= 1.1;
  }
  const columns = countFor(stepX);
  const rows = countFor(stepY);

  const stamps: OnScreenWatermarkStamp[] = [];
  for (let row = 0; row < rows; row += 1) {
    const shift = row % 2 === 1 ? stepX / 2 : 0;
    for (let column = 0; column < columns; column += 1) {
      stamps.push({
        key: `${row}-${column}`,
        x: Math.round(column * stepX + shift),
        y: Math.round(row * stepY),
      });
    }
  }

  return {
    lines: text,
    fontSizePx,
    lineHeightPx,
    rotationDeg: ON_SCREEN_WATERMARK_ROTATION_DEG,
    squareSize,
    offsetX: Math.round((width - squareSize) / 2),
    offsetY: Math.round((height - squareSize) / 2),
    stepX,
    stepY,
    stamps,
  };
};

export type OnScreenWatermarkMeasurement = {
  width: number;
  height: number;
  /** The box the overlay fills: the zoom wrapper or the player element. */
  containerWidth: number;
  containerHeight: number;
  visibility: string;
  opacity: number;
  stampCount: number;
};

export type OnScreenWatermarkJudgement = "waiting" | "not_drawn" | "drawn";

/**
 * `drawn` only when the overlay has a size, is visible and shows stamps.
 * With no size anywhere (nothing laid out yet, or the whole viewer hidden)
 * it waits, and the gate's 5-second limit decides; an overlay with no size
 * over a box that has one (a zero-size overlay) is `not_drawn`.
 */
export const judgeOnScreenWatermark = (
  measurement: OnScreenWatermarkMeasurement,
): OnScreenWatermarkJudgement => {
  if (!(measurement.width > 0 && measurement.height > 0)) {
    return measurement.containerWidth > 0 && measurement.containerHeight > 0
      ? "not_drawn"
      : "waiting";
  }
  if (measurement.visibility !== "visible") return "not_drawn";
  if (!(measurement.opacity > 0)) return "not_drawn";
  if (measurement.stampCount < 1) return "not_drawn";
  return "drawn";
};

const STAMP_SELECTOR = "[data-dk-watermark-stamp]";

const measureOnScreenWatermark = (
  element: HTMLElement,
): OnScreenWatermarkMeasurement => {
  const style = window.getComputedStyle(element);
  const container = element.parentElement;
  return {
    width: element.offsetWidth,
    height: element.offsetHeight,
    containerWidth: container?.offsetWidth ?? 0,
    containerHeight: container?.offsetHeight ?? 0,
    visibility: style.visibility,
    opacity: Number.parseFloat(style.opacity),
    stampCount: element.querySelectorAll(STAMP_SELECTOR).length,
  };
};

type OnScreenWatermarkProps = {
  lines: readonly string[];
  onDrawn: (ok: boolean) => void;
  className?: string;
};

export const OnScreenWatermark: React.FC<OnScreenWatermarkProps> = ({
  lines,
  onDrawn,
  className,
}) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const onDrawnRef = useRef(onDrawn);

  useLayoutEffect(() => {
    onDrawnRef.current = onDrawn;
  }, [onDrawn]);

  const layout = useMemo(
    () =>
      layoutOnScreenWatermark({
        width: size.width,
        height: size.height,
        lines,
      }),
    [lines, size.height, size.width],
  );

  // Lay the stamps out for the box's real size first, then report whether
  // the mark is on screen. Layout effects run before paint, also in a
  // background tab (no animation frame is needed).
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    if (width !== size.width || height !== size.height) {
      setSize({ width, height });
      return;
    }
    const verdict = judgeOnScreenWatermark(measureOnScreenWatermark(element));
    if (verdict !== "waiting") onDrawnRef.current(verdict === "drawn");
  }, [layout, size.height, size.width]);

  // Zoom, a phone turning, or the player's fullscreen resize the box.
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      setSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-dk-on-screen-watermark=""
      className={cn(
        "pointer-events-none absolute inset-0 z-[1] overflow-hidden select-none",
        className,
      )}
    >
      {layout ? (
        <div
          className="absolute"
          style={{
            left: layout.offsetX,
            top: layout.offsetY,
            width: layout.squareSize,
            height: layout.squareSize,
            transform: `rotate(${layout.rotationDeg}deg)`,
            transformOrigin: "center center",
          }}
        >
          {layout.stamps.map((stamp) => (
            <div
              key={stamp.key}
              data-dk-watermark-stamp=""
              className="absolute text-center font-semibold whitespace-pre text-white/60 [text-shadow:0_0_2px_rgb(0_0_0/0.7),0_1px_2px_rgb(0_0_0/0.5)]"
              style={{
                left: stamp.x,
                top: stamp.y,
                fontSize: layout.fontSizePx,
                lineHeight: `${layout.lineHeightPx}px`,
                transform: "translate(-50%, -50%)",
              }}
            >
              {layout.lines.join("\n")}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

/** V3: shown instead of an image or video whose mark could not be drawn. */
export const OnScreenWatermarkFailure: React.FC<{ className?: string }> = ({
  className,
}) => {
  const { messages } = usePublicMessages();
  return (
    <div className={cn("h-full w-full", className)}>
      <div className="flex h-full min-h-[240px] items-center justify-center bg-muted/25 p-3 md:p-5">
        <div
          role="alert"
          data-dk-watermark-failed=""
          className="dk-nocturne-surface relative w-full max-w-md overflow-hidden rounded-lg p-5 text-center text-foreground sm:p-6"
        >
          <div
            aria-hidden="true"
            className="absolute inset-x-0 top-0 h-px bg-destructive/65"
          />
          <div className="mx-auto mb-4 flex size-10 items-center justify-center rounded border border-destructive/25 bg-destructive/8 text-destructive">
            <ShieldWarning className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="text-sm leading-relaxed text-pretty">
            {messages.watermarkFailed}
          </p>
        </div>
      </div>
    </div>
  );
};
