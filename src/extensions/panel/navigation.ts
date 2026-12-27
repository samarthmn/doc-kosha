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

/** A move that has begun and whose page is not there yet. */
type PendingMove = {
  pathname: string;
  reached: Reached;
  /** The person clicked on something since. */
  isStale: boolean;
};

let pending: PendingMove | null = null;
const reachedByEntry = new Map<string, Reached>();

type NavigationWindow = Window & {
  navigation?: { currentEntry?: { key?: string } | null };
};

/** The entry of the history; its address where the browser has no key. */
const currentEntryKey = (): string =>
  (window as NavigationWindow).navigation?.currentEntry?.key ??
  window.location.href;

/** `app` moves the person to a path. Nothing to follow when it is open. */
export const beginPanelMove = (pathname: string): void => {
  pending =
    pathname === window.location.pathname
      ? null
      : { pathname, reached: "panel", isStale: false };
};

export const isMoving = (): boolean => pending !== null;

const beginHistoryMove = (): void => {
  pending = {
    pathname: window.location.pathname,
    reached: reachedByEntry.get(currentEntryKey()) ?? "person",
    isStale: false,
  };
  // Its marks belong to the page the person comes from.
  panelStore.setState({ openRequest: null });
};

const noticeClick = (): void => {
  if (pending) pending.isStale = true;
};

export const followHistory = (): (() => void) => {
  window.addEventListener("popstate", beginHistoryMove);
  document.addEventListener("click", noticeClick, true);
  return () => {
    window.removeEventListener("popstate", beginHistoryMove);
    document.removeEventListener("click", noticeClick, true);
    pending = null;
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
    const reached =
      pending && (pending.pathname === pathname || !pending.isStale)
        ? pending.reached
        : "person";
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
  reachedByEntry.set(currentEntryKey(), panelStore.getState().reached);
};
