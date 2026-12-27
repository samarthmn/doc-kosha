import type {
  ExtensionApp,
  ExtensionOpenDocumentInput,
} from "@dockosha/extension-api";
import { DOCUMENT_PAGE_PARAM } from "@/components/documents/internal/documentPageLink";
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

/** A path of this app: neither another website nor a script. */
const isAppPath = (path: string): boolean => /^\/(?![/\\])/u.test(path);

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
    if (!isAppPath(path)) {
      console.error("[extensions] navigate needs a path of the app");
      return;
    }
    if (!router) window.location.assign(path);
    else if (options?.replace) router.replace(path);
    else router.push(path);
  },
  openDocument: (input) => {
    const path = documentPath(input);
    const pageNumber = usablePageNumber(input.pageNumber);
    const href = pageNumber
      ? `${path}?${DOCUMENT_PAGE_PARAM}=${pageNumber}`
      : path;
    // Nobody may be there to take the marks, so a failure is caught here too.
    input.marks?.catch(() => undefined);
    panelStore.setState({
      openRequest: {
        documentId: input.documentId,
        dataRoomId: input.dataRoomId,
        pageNumber,
        marks: input.marks ?? null,
      },
    });
    const { pathname, search } = window.location;
    // The address already says so: the page takes the request alone.
    if (`${pathname}${search}` === href) return;
    if (!router) window.location.assign(href);
    else router.push(href, { scroll: pathname !== path });
  },
  openPanel: (request) => {
    panelStore.setState({
      isOpen: true,
      request: request ? { ...request } : null,
    });
  },
  closePanel: () => {
    panelStore.setState({ isOpen: false, request: null });
  },
} satisfies ExtensionApp);
