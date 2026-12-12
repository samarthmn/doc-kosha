"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** PDF and image time stops counting after this long without input (Q19). */
export const IDLE_LIMIT_MS = 120_000;

/**
 * PDF and image time counts only while the tab is visible and focused and the
 * viewer gave input (pointer, touch, wheel, scroll or key) within the idle
 * limit. New input resumes it.
 */
export const isActivityCounting = ({
  visible,
  focused,
  lastInputAt,
  now,
}: {
  visible: boolean;
  focused: boolean;
  lastInputAt: number;
  now: number;
}): boolean => visible && focused && now - lastInputAt < IDLE_LIMIT_MS;

/**
 * Where a dwell segment ending `now` may count up to: `now`, or the idle
 * deadline if that passed first, so a late timer (or a laptop that slept with
 * the viewer open) never adds time past it.
 */
export const countedActivityEnd = ({
  lastInputAt,
  now,
}: {
  lastInputAt: number;
  now: number;
}): number => Math.min(now, lastInputAt + IDLE_LIMIT_MS);

// Scroll does not bubble, so input is captured on the window.
const INPUT_EVENTS = [
  "pointerdown",
  "pointermove",
  "touchstart",
  "wheel",
  "scroll",
  "keydown",
] as const;
const INPUT_LISTENER_OPTIONS: AddEventListenerOptions = {
  capture: true,
  passive: true,
};

const readVisible = (): boolean =>
  typeof document === "undefined" || document.visibilityState !== "hidden";

const readFocused = (): boolean =>
  typeof document === "undefined" ||
  typeof document.hasFocus !== "function" ||
  document.hasFocus();

type PageActivity = {
  /** True while PDF or image time may count. */
  isActive: boolean;
  /** The end a dwell segment closing at `now` may count up to. */
  countedUntil: (now: number) => number;
};

export const usePageActivity = (): PageActivity => {
  // Opening the page, and bringing it back in front of the viewer (visible
  // and focused), count as input: each takes the viewer's own click or key.
  const [openedAt] = useState(() => Date.now());
  const lastInputAtRef = useRef(openedAt);
  const [isActive, setIsActive] = useState<boolean>(
    () => readVisible() && readFocused(),
  );

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    let counting = false;
    let idleTimer: number | null = null;

    const evaluate = () => {
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
        idleTimer = null;
      }
      const now = Date.now();
      counting = isActivityCounting({
        visible: readVisible(),
        focused: readFocused(),
        lastInputAt: lastInputAtRef.current,
        now,
      });
      setIsActive(counting);
      if (counting) {
        // Check again at the idle deadline; input before then pushes it back.
        idleTimer = window.setTimeout(
          evaluate,
          lastInputAtRef.current + IDLE_LIMIT_MS - now,
        );
      }
    };

    const handleInput = () => {
      lastInputAtRef.current = Date.now();
      if (!counting) {
        evaluate();
      }
    };

    const handleReturn = () => {
      if (readVisible() && readFocused()) {
        lastInputAtRef.current = Date.now();
      }
      evaluate();
    };

    evaluate();
    for (const type of INPUT_EVENTS) {
      window.addEventListener(type, handleInput, INPUT_LISTENER_OPTIONS);
    }
    document.addEventListener("visibilitychange", handleReturn);
    window.addEventListener("focus", handleReturn);
    window.addEventListener("blur", evaluate);
    return () => {
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
      }
      for (const type of INPUT_EVENTS) {
        window.removeEventListener(type, handleInput, INPUT_LISTENER_OPTIONS);
      }
      document.removeEventListener("visibilitychange", handleReturn);
      window.removeEventListener("focus", handleReturn);
      window.removeEventListener("blur", evaluate);
    };
  }, []);

  const countedUntil = useCallback(
    (now: number) =>
      countedActivityEnd({ lastInputAt: lastInputAtRef.current, now }),
    [],
  );

  return { isActive, countedUntil };
};
