"use client";

import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { useStore } from "zustand";
import type { SidebarLayoutTransitionSession } from "@/components/layouts/sidebarLayoutTransition";
import { useOptionalSidebarLayoutTransitionCoordinator } from "@/components/layouts/SidebarLayoutTransitionContext";
import { cn } from "@/lib/utils";
import { DEFAULT_PANEL_WIDTH, panelStore } from "./store";

const MIN_WIDTH = 360;
const MAX_WIDTH = 640;
/** What the page keeps, unless the window is too small for both. */
const MIN_PAGE_WIDTH = 420;
const KEY_STEP = 20;
const STORAGE_KEY = "dk-extension-panel-width";

const clamp = (value: number, max: number): number =>
  Math.round(Math.min(Math.max(value, MIN_WIDTH), max));

/** The panel's width in the `space` it shares with the page. */
export const usePanelWidth = (
  space: number | null,
): { width: number; max: number } => {
  const wanted = useStore(panelStore, (state) => state.width);
  const max =
    space === null ? MAX_WIDTH : clamp(space - MIN_PAGE_WIDTH, MAX_WIDTH);
  return { width: clamp(wanted, max), max };
};

/** The browser keeps the width. It can refuse to, and nothing depends on it. */
export const loadPanelWidth = (): void => {
  try {
    const stored = Number(window.localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(stored) && stored > 0) {
      panelStore.setState({ width: clamp(stored, MAX_WIDTH) });
    }
  } catch {
    // The usual width stays.
  }
};

const savePanelWidth = (): void => {
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      String(panelStore.getState().width),
    );
  } catch {
    // The width counts until the page is loaded again.
  }
};

type Drag = {
  pointerId: number;
  startX: number;
  startWidth: number;
  session: SidebarLayoutTransitionSession | null;
};

type PanelResizeHandleProps = {
  /** The panel's name. */
  label: string;
  width: number;
  max: number;
  className?: string;
};

/**
 * The left edge of the panel. Dragged by mouse or finger, or moved with the
 * arrow keys, Home and End; a double click brings the usual width back. While
 * it is dragged, document viewers wait before they measure themselves again,
 * as they do for the sidebar.
 */
export function PanelResizeHandle({
  label,
  width,
  max,
  className,
}: PanelResizeHandleProps) {
  const coordinator = useOptionalSidebarLayoutTransitionCoordinator();
  const dragRef = useRef<Drag | null>(null);

  const endDrag = (): void => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (drag.session) coordinator?.cancel(drag.session);
    savePanelWidth();
  };
  const endDragRef = useRef(endDrag);
  useEffect(() => {
    endDragRef.current = endDrag;
  });
  useEffect(() => () => endDragRef.current(), []);

  const choose = (next: number): void => {
    panelStore.setState({ width: clamp(next, max) });
  };
  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      session: coordinator?.begin(width) ?? null,
    };
  };
  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    choose(drag.startWidth + drag.startX - event.clientX);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = {
      ArrowLeft: width + KEY_STEP,
      ArrowRight: width - KEY_STEP,
      Home: MIN_WIDTH,
      End: max,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    choose(next);
    savePanelWidth();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Width of ${label}`}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={max}
      aria-valuenow={width}
      aria-valuetext={`${width} pixels`}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={() => {
        choose(DEFAULT_PANEL_WIDTH);
        savePanelWidth();
      }}
      onKeyDown={handleKeyDown}
      className={cn(
        "group absolute inset-y-0 left-0 z-10 w-2 cursor-col-resize touch-none outline-none select-none pointer-coarse:w-4",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 w-0.5 bg-transparent transition-colors group-hover:bg-primary/60 group-focus-visible:bg-ring motion-reduce:transition-none"
      />
      <span
        aria-hidden="true"
        className="absolute top-1/2 left-0.5 h-10 w-1 -translate-y-1/2 rounded-full bg-border transition-colors group-hover:bg-primary group-focus-visible:bg-ring motion-reduce:transition-none"
      />
    </div>
  );
}
