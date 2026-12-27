import type {
  ExtensionApp,
  ExtensionOpenDocumentInput,
} from "@dockosha/extension-api";
import { DOCUMENT_PAGE_PARAM } from "@/components/documents/internal/documentPageLink";
import { rememberFocus } from "./focus";
import { beginPanelMove, isMoving } from "./navigation";
import { takesPanel } from "./page";
import { panelStore } from "./store";

/** The part of the app's router that `app` uses. */
type AppRouter = {
  push: (href: string, options?: { scroll?: boolean }) => void;
  replace: (href: string, options?: { scroll?: boolean }) => void;
};

let router: AppRouter | null = null;

/** The panel host lends the router while the signed-in screens are open. */
export const lendRouter = (current: AppRouter): (() => void) => {
  router = current;
  return () => {
    if (router === current) router = null;
  };
};

/** The address of a path of this app; null for another website or a script. */
const readAppPath = (path: string): URL | null => {
  if (!path.startsWith("/")) return null;
  try {
    const url = new URL(path, window.location.origin);
    return url.origin === window.location.origin ? url : null;
  } catch {
    return null;
  }
};

const documentPath = ({
  documentId,
  dataRoomId,
}: ExtensionOpenDocumentInput): string => {
  const base = dataRoomId
    ? `/data-rooms/${encodeURIComponent(dataRoomId)}/documents/view/`
    : "/documents/view/";
  return `${base}${encodeURIComponent(documentId)}`;
};

const usablePageNumber = (pageNumber: number | undefined): number | null =>
  pageNumber !== undefined && Number.isSafeInteger(pageNumber) && pageNumber > 0
    ? pageNumber
    : null;

/**
 * `app` for the add-on's components. One object for the whole browser tab, so
 * it never makes a component draw again.
 */
export const extensionApp: ExtensionApp = Object.freeze({
  navigate: (path, options) => {
    const url = readAppPath(path);
    if (!url) {
      console.error("[extensions] navigate needs a path of the app");
      return;
    }
    const href = `${url.pathname}${url.search}${url.hash}`;
    beginPanelMove(url.pathname);
    if (!router) window.location.assign(href);
    else if (options?.replace) router.replace(href);
    else router.push(href);
  },
  openDocument: (input) => {
    const path = documentPath(input);
    const pageNumber = usablePageNumber(input.pageNumber);
    const href = pageNumber
      ? `${path}?${DOCUMENT_PAGE_PARAM}=${pageNumber}`
      : path;
    // Nobody may be there to take the marks, so a failure is caught here too.
    input.marks?.catch(() => undefined);
    panelStore.setState(({ dock, isOpen }) => ({
      openRequest: {
        documentId: input.documentId,
        dataRoomId: input.dataRoomId,
        pageNumber,
        marks: input.marks ?? null,
      },
      // The page would stay behind it.
      isOpen: isOpen && dock !== "cover",
    }));
    const { pathname, search } = window.location;
    beginPanelMove(path);
    // The address already says so: the page takes the request alone.
    if (`${pathname}${search}` === href) return;
    if (!router) window.location.assign(href);
    else router.push(href, { scroll: pathname !== path });
  },
  openPanel: (request) => {
    // On a page without a panel it waits for the page that comes, if any.
    if (!takesPanel(panelStore.getState().page) && !isMoving()) return;
    rememberFocus();
    panelStore.setState(({ openCount }) => ({
      isOpen: true,
      openCount: openCount + 1,
      request: request ? { ...request } : null,
    }));
  },
  closePanel: () => {
    panelStore.setState({ isOpen: false, request: null });
  },
} satisfies ExtensionApp);
