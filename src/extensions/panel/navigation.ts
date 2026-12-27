import type { ExtensionPlace } from "@dockosha/extension-api";
import { NO_PAGE, readPage } from "./page";
import { panelStore } from "./store";

/**
 * Follows the address: what the page is, and whether the person came there by
 * hand or through the panel. Back and Forward bring back what was true for
 * that entry of the browser's history. Next.js replaces the state object of
 * an entry whenever it likes, so the answers are kept here, by entry.
 */

type Reached = ExtensionPlace["reached"];

/** A move by the panel that has begun and whose page is not there yet. */
type PendingMove = {
  pathname: string;
  /** The person clicked on something since. */
  isStale: boolean;
};

let pending: PendingMove | null = null;
const reachedByEntry = new Map<string, Reached>();
let lastEntry: string | null = null;

type NavigationWindow = Window & {
  navigation?: { currentEntry?: { key?: string } | null };
};

/**
 * The entry of the history, which keeps its key for good. Older browsers name
 * none: there, Back and Forward count as reached by hand.
 */
const currentEntryKey = (): string | null =>
  (window as NavigationWindow).navigation?.currentEntry?.key ?? null;

/**
 * What was true for this entry when the person was here before, or null for a
 * new entry. No event tells this in time: the router can draw the page first.
 */
const recallArrival = (): Reached | null => {
  const entry = currentEntryKey();
  return entry === null || entry === lastEntry
    ? null
    : (reachedByEntry.get(entry) ?? null);
};

/** `app` moves the person to a path. Nothing to follow when it is open. */
export const beginPanelMove = (pathname: string): void => {
  pending =
    pathname === window.location.pathname ? null : { pathname, isStale: false };
};

export const isMoving = (): boolean => pending !== null;

/** Back and Forward: the marks belong to what the panel opened before. */
const forgetRequest = (): void => {
  panelStore.setState({ openRequest: null });
};

const noticeClick = (): void => {
  if (pending) pending.isStale = true;
};

export const followHistory = (): (() => void) => {
  window.addEventListener("popstate", forgetRequest);
  document.addEventListener("click", noticeClick, true);
  return () => {
    window.removeEventListener("popstate", forgetRequest);
    document.removeEventListener("click", noticeClick, true);
    pending = null;
    lastEntry = null;
    reachedByEntry.clear();
    panelStore.setState({
      isOpen: false,
      request: null,
      openRequest: null,
      page: NO_PAGE,
      reached: "person",
    });
  };
};

/** The app shows another path. Runs before the new page says its place. */
export const arriveAt = (pathname: string): void => {
  panelStore.setState((state) => {
    const page = readPage(pathname);
    const openRequest =
      state.openRequest?.documentId === page.documentId
        ? state.openRequest
        : null;
    // Another tab of the same document, or a redirect: still the same place.
    if (page.key !== null && page.key === state.page.key) {
      return { page, openRequest };
    }
    // A redirect can lead elsewhere than the move said.
    const isPanelMove =
      pending !== null && (pending.pathname === pathname || !pending.isStale);
    const reached = recallArrival() ?? (isPanelMove ? "panel" : "person");
    return {
      page,
      openRequest,
      reached,
      isOpen: state.isOpen && page.kind !== "none",
      // What was asked for on another page is over when the person moves on.
      request: reached === "person" ? null : state.request,
    };
  });
};

/** The address is in the history now, so its answer can be kept. */
export const keepArrival = (): void => {
  pending = null;
  lastEntry = currentEntryKey();
  if (lastEntry) {
    reachedByEntry.set(lastEntry, panelStore.getState().reached);
  }
};
