"use client";

import type {
  ExtensionJsonObject,
  ExtensionPanel,
  ExtensionPanelDock,
  ExtensionPlace,
} from "@dockosha/extension-api";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { useInstalledPaidFeatures } from "@/hooks/useInstalledPaidFeatures";
import { subscribeToUploadEnd } from "@/modules/documents/uploadedDocuments";
import { useGlobalStore } from "@/providers/globalStoreProvider";
import { ExtensionErrorBoundary, getClientExtension } from "../client";
import { visibleEntries } from "../slotVisibility";
import { announceFilesChanged } from "./index";
import { extensionApp } from "./app";
import {
  PANEL_ATTRIBUTE,
  rememberInside,
  returnFocus,
  whenVisible,
} from "./focus";
import { placeKey, takesPanel } from "./page";
import { isPanelShown, panelStore, resolveCurrentPlace } from "./store";
import { loadPanelWidth, PanelResizeHandle, usePanelWidth } from "./width";

/**
 * Draws the add-on's panel. React draws it into one element of its own, and
 * that element moves: beside the page, into the right column of a document, or
 * over the whole screen. So chat, typed text and running work of the add-on
 * stay while the person moves around.
 */

/** From here on page and panel stand next to each other (Tailwind's `lg`). */
const WIDE_SCREEN = "(min-width: 64rem)";
const NARROW_PAGE_WIDTH = 768;

const subscribeToScreen = (listener: () => void): (() => void) => {
  const query = window.matchMedia(WIDE_SCREEN);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};
const useIsWideScreen = (): boolean =>
  useSyncExternalStore(
    subscribeToScreen,
    () => window.matchMedia(WIDE_SCREEN).matches,
    () => true,
  );

type ArrivedPlace = { workspaceId: string; place: ExtensionPlace };

/**
 * The place for the panel. Address and page have to agree first: until the new
 * page has said its name, the place before stays, but never one of another
 * room or workspace.
 */
const useArrivedPlace = (
  currentWorkspaceId: string | null,
): ArrivedPlace | null => {
  const layers = useStore(panelStore, (state) => state.layers);
  const page = useStore(panelStore, (state) => state.page);
  const reached = useStore(panelStore, (state) => state.reached);
  const arrived = useMemo<ArrivedPlace | null>(() => {
    const current = resolveCurrentPlace(layers);
    if (!current || placeKey(current.place) !== page.key) return null;
    return {
      workspaceId: current.workspaceId,
      place: { ...current.place, reached },
    };
  }, [layers, page.key, reached]);

  const [last, setLast] = useState<ArrivedPlace | null>(arrived);
  const canStay =
    last !== null &&
    page.key !== null &&
    (last.place.dataRoom?.id ?? null) === page.dataRoomId &&
    (page.dataRoomId !== null || last.workspaceId === currentWorkspaceId);
  const next = arrived ?? (canStay ? last : null);
  if (next !== last) setLast(next);
  return next;
};

/** The add-on's panel when this workspace has it. */
const useAvailablePanel = (
  workspaceId: string | null,
): ExtensionPanel | null => {
  const declared = getClientExtension()?.panel ?? null;
  const features = useInstalledPaidFeatures(
    declared?.hiddenUntilEnabled ? workspaceId : null,
  );
  return declared &&
    workspaceId &&
    visibleEntries([declared], features).length > 0
    ? declared
    : null;
};

/**
 * Counts the homes the open panel had: a data room, or the library. Each gets
 * a component of its own, so nothing of one room is ever drawn in another. A
 * panel opened on the list of data rooms goes along into the first room.
 */
const usePanelGeneration = (
  arrived: ArrivedPlace | null,
  isShown: boolean,
): number => {
  const [state, setState] = useState<{ home: string | null; count: number }>({
    home: null,
    count: 0,
  });
  const home = !isShown
    ? null
    : arrived
      ? `${arrived.workspaceId}/${arrived.place.dataRoom?.id ?? "library"}`
      : state.home;
  if (home === state.home) return state.count;
  const next = {
    home,
    count: home && state.home ? state.count + 1 : state.count,
  };
  setState(next);
  return next.count;
};

type SlotProps = { onSlot: (element: HTMLDivElement | null) => void };

/** Beside the page, as high as the window. */
function SidePanel({ label, onSlot }: SlotProps & { label: string }) {
  const [space, setSpace] = useState<number | null>(null);
  const { width, max } = usePanelWidth(space);

  useLayoutEffect(() => {
    const main = document.getElementById("main-content");
    // The window's own width, so that a scroll bar that comes and goes cannot
    // move the edge.
    const measure = (): void =>
      setSpace(
        Math.round(
          window.innerWidth - (main?.getBoundingClientRect().left ?? 0),
        ),
      );
    measure();
    window.addEventListener("resize", measure);
    const observer = new ResizeObserver(measure);
    if (main) observer.observe(main);
    return () => {
      window.removeEventListener("resize", measure);
      observer.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    panelStore.setState({
      inset: width,
      isPageNarrow: space !== null && space - width < NARROW_PAGE_WIDTH,
    });
  }, [space, width]);
  useLayoutEffect(
    () => () => panelStore.setState({ inset: 0, isPageNarrow: false }),
    [],
  );

  return (
    <div
      className="sticky top-0 z-10 h-dvh shrink-0 border-l border-border bg-background"
      style={{ width }}
      data-testid="extension-panel-side"
    >
      <div ref={onSlot} className="h-full" />
      <PanelResizeHandle label={label} width={width} max={max} />
    </div>
  );
}

/** Over the whole screen. The layout takes the page out of reach meanwhile. */
function CoverPanel({ onSlot }: SlotProps) {
  useEffect(() => {
    const { style } = document.documentElement;
    const before = style.overflow;
    style.overflow = "hidden";
    return () => {
      style.overflow = before;
    };
  }, []);
  return (
    <div
      ref={onSlot}
      className="fixed inset-x-0 top-0 z-50 h-dvh animate-in bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] duration-200 fade-in-0 slide-in-from-bottom-4 motion-reduce:animate-none"
      data-testid="extension-panel-cover"
    />
  );
}

type PanelBodyProps = {
  /** Another one takes a new component; see `usePanelGeneration`. */
  generation: number;
  panel: ExtensionPanel;
  workspaceId: string;
  place: ExtensionPlace | null;
  filesChanged: number;
  request: ExtensionJsonObject | null;
  dock: ExtensionPanelDock;
};

const isInsideLayer = (target: EventTarget): boolean =>
  target instanceof Element &&
  target.closest("dialog, [role=dialog] [role=dialog], [role=menu]") !== null;

const PanelBody = memo(function PanelBody({
  generation,
  panel,
  workspaceId,
  dock,
  ...rest
}: PanelBodyProps) {
  const Panel = panel.component;
  const isCover = dock === "cover";
  const closeWithEscape = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    // The key belongs to a word being composed, or to a dialog in the panel.
    if (event.nativeEvent.isComposing || isInsideLayer(event.target)) return;
    extensionApp.closePanel();
  };
  return (
    <section
      {...{ [PANEL_ATTRIBUTE]: "" }}
      role={isCover ? "dialog" : "region"}
      aria-modal={isCover ? true : undefined}
      aria-label={panel.label}
      tabIndex={-1}
      onKeyDown={isCover ? closeWithEscape : undefined}
      className="relative h-full min-h-0 overflow-y-auto overscroll-contain text-foreground outline-none"
    >
      <ExtensionErrorBoundary
        key={`${workspaceId}:${generation}`}
        label={`panel ${panel.id}`}
        fallback={
          <div className="space-y-4 p-6 text-center">
            <EmptyState
              title="This panel could not be shown"
              description="Close it and open it again."
            />
            <Button
              type="button"
              variant="outline"
              onClick={extensionApp.closePanel}
            >
              Close
            </Button>
          </div>
        }
      >
        <Panel
          workspaceId={workspaceId}
          dock={dock}
          app={extensionApp}
          {...rest}
        />
      </ExtensionErrorBoundary>
    </section>
  );
});

const makePanelElement = (): HTMLDivElement => {
  const element = document.createElement("div");
  element.className = "h-full min-h-0";
  return element;
};

export default function ExtensionPanelFrame() {
  const currentWorkspaceId = useGlobalStore(
    (store) => store.currentWorkspaceId,
  );
  const arrived = useArrivedPlace(currentWorkspaceId);
  const workspaceId = arrived?.workspaceId ?? currentWorkspaceId;
  const panel = useAvailablePanel(workspaceId);
  useLayoutEffect(() => {
    panelStore.setState({ panel });
    return () => panelStore.setState({ panel: null });
  }, [panel]);
  useEffect(loadPanelWidth, []);

  // --- Where it stands
  const isShown = useStore(panelStore, isPanelShown);
  const isDocument = useStore(
    panelStore,
    ({ page }) => page.kind === "document",
  );
  const documentDock = useStore(panelStore, (state) => state.documentDock);
  const isWide = useIsWideScreen();
  const [sideSlot, setSideSlot] = useState<HTMLDivElement | null>(null);
  const [coverSlot, setCoverSlot] = useState<HTMLDivElement | null>(null);
  const dock: ExtensionPanelDock | null =
    !isShown || !panel || !workspaceId
      ? null
      : !isWide
        ? "cover"
        : isDocument && documentDock
          ? "document"
          : "side";
  useLayoutEffect(() => {
    panelStore.setState({ dock });
    return () => panelStore.setState({ dock: null });
  }, [dock]);

  const [element] = useState(makePanelElement);
  const memoryRef = useRef<ReturnType<typeof rememberInside> | null>(null);
  useLayoutEffect(() => {
    const memory = rememberInside(element);
    memoryRef.current = memory;
    return () => {
      memory.stop();
      element.remove();
    };
  }, [element]);
  const slot =
    dock === "side"
      ? sideSlot
      : dock === "cover"
        ? coverSlot
        : dock === "document"
          ? documentDock
          : null;
  useLayoutEffect(() => {
    if (!slot || element.parentElement === slot) return;
    slot.append(element);
    return whenVisible(slot, () => memoryRef.current?.restore());
  }, [element, slot]);

  // --- The focus: in when it is opened, not when the person comes back to it
  const openCount = useStore(panelStore, (state) => state.openCount);
  const focusedCount = useRef(0);
  useEffect(() => {
    if (!slot || focusedCount.current === openCount) return;
    return whenVisible(slot, () => {
      focusedCount.current = openCount;
      const section = element.querySelector<HTMLElement>(
        `[${PANEL_ATTRIBUTE}]`,
      );
      if (!section?.contains(document.activeElement)) {
        section?.focus({ preventScroll: true });
      }
    });
  }, [element, slot, openCount]);
  useEffect(() => {
    if (!isShown) return;
    return () => {
      if (takesPanel(panelStore.getState().page)) returnFocus();
    };
  }, [isShown]);

  const generation = usePanelGeneration(arrived, isShown);

  // --- Uploads into the open place, also those begun on another page
  const hasPlace = arrived !== null;
  const dataRoomId = arrived?.place.dataRoom?.id ?? null;
  useEffect(() => {
    if (!hasPlace) return;
    return subscribeToUploadEnd(dataRoomId, announceFilesChanged);
  }, [hasPlace, dataRoomId]);

  const request = useStore(panelStore, (state) => state.request);
  const filesChanged = useStore(panelStore, (state) => state.filesChanged);
  if (!dock || !panel || !workspaceId) return null;
  return (
    <>
      {dock === "side" ? (
        <SidePanel label={panel.label} onSlot={setSideSlot} />
      ) : null}
      {dock === "cover" ? <CoverPanel onSlot={setCoverSlot} /> : null}
      {createPortal(
        <PanelBody
          generation={generation}
          panel={panel}
          workspaceId={workspaceId}
          place={arrived?.place ?? null}
          filesChanged={filesChanged}
          request={request}
          dock={dock}
        />,
        element,
      )}
    </>
  );
}
