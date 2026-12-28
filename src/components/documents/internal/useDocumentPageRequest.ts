"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useSearchParams } from "next/navigation";
import type { PdfPageRequest } from "@/components/documents/pdf/engine/MozillaPdfViewer";
import {
  clampPercent,
  type PageArea,
} from "@/components/documents/pdf/geometry/pageAreas";
import { readDocumentPageParam } from "@/components/documents/internal/documentPageLink";
import {
  useDocumentOpenRequest,
  type DocumentOpenRequest,
} from "@/extensions/panel";

type RequestMarks = Awaited<NonNullable<DocumentOpenRequest["marks"]>>;

/** A request of the panel that this page follows, and the file it was for. */
type AcceptedRequest = {
  request: DocumentOpenRequest;
  fileKey: string;
};

const NO_MARKS: readonly PageArea[] = [];
const MAX_MARKS = 250;

/** Each request opens a page once, also when the person comes back later. */
const takenRequests = new WeakSet<DocumentOpenRequest>();

const toPageAreas = (marks: RequestMarks): readonly PageArea[] =>
  marks
    .slice(0, MAX_MARKS)
    .map(({ pageIndex, area }) => ({
      pageIndex,
      left: clampPercent(area.left),
      top: clampPercent(area.top),
      width: clampPercent(area.width),
      height: clampPercent(area.height),
    }))
    .filter(({ width, height }) => width > 0 && height > 0);

/** On small screens the reader may be far below the viewer. */
const bringViewerIntoView = (viewer: HTMLElement): void => {
  const { top, bottom, height } = viewer.getBoundingClientRect();
  const visible = Math.min(bottom, window.innerHeight) - Math.max(top, 0);
  if (visible >= height / 2) return;
  viewer.scrollIntoView({ block: "center", behavior: "auto" });
};

type DocumentPageRequestArgs = {
  documentId: string;
  /** Changes with the file on the screen. Marks belong to one file. */
  fileKey: string;
  viewerRootRef: RefObject<HTMLElement | null>;
};

type DocumentPageRequest = {
  /** The page to show. A new object goes there again. */
  pageRequest: PdfPageRequest | null;
  /** Places to mark on the pages; empty when there are none. */
  marks: readonly PageArea[];
  /** The page the panel opened, while its marks may still show. */
  openedByPanel: { pageNumber: number | null } | null;
  clearMarks: () => void;
};

/**
 * Which page of the open document to show. The address asks with `?page=7`,
 * the add-on's panel with `app.openDocument`, which can also bring places to
 * mark on the page.
 */
export const useDocumentPageRequest = ({
  documentId,
  fileKey,
  viewerRootRef,
}: DocumentPageRequestArgs): DocumentPageRequest => {
  const searchParams = useSearchParams();
  const requestedPage = readDocumentPageParam(searchParams);
  const [pageRequest, setPageRequest] = useState<PdfPageRequest | null>(() =>
    requestedPage === null ? null : { pageNumber: requestedPage },
  );

  const openRequest = useDocumentOpenRequest(documentId);
  const [requestAtStart] = useState(openRequest);
  const [accepted, setAccepted] = useState<AcceptedRequest | null>(null);
  const [marks, setMarks] = useState<readonly PageArea[]>(NO_MARKS);
  // The page the viewer already went to, before the address could say it.
  const pageBeforeAddressRef = useRef<number | null>(null);
  const clearMarks = useCallback(() => setAccepted(null), []);

  // `?page=7` opens the document at page 7, and so does a link to another page
  // while the document is open. Other addresses leave the viewer where it is.
  useEffect(() => {
    const isShown =
      requestedPage !== null && pageBeforeAddressRef.current === requestedPage;
    pageBeforeAddressRef.current = null;
    if (isShown) return;
    setPageRequest(
      requestedPage === null ? null : { pageNumber: requestedPage },
    );
  }, [requestedPage]);

  // Following the link the address already shows changes no address, so a
  // reader who has scrolled away is brought back from the click itself.
  useEffect(() => {
    if (requestedPage === null) return;
    const handleClick = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const link =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (!(link instanceof HTMLAnchorElement)) return;
      if (link.target && link.target !== "_self") return;
      if (
        link.origin === window.location.origin &&
        link.pathname === window.location.pathname &&
        readDocumentPageParam(new URLSearchParams(link.search)) ===
          requestedPage
      ) {
        setPageRequest({ pageNumber: requestedPage });
      }
    };
    document.addEventListener("click", handleClick, true);
    return () => document.removeEventListener("click", handleClick, true);
  }, [requestedPage]);

  useEffect(() => {
    if (!openRequest || takenRequests.has(openRequest)) return;
    takenRequests.add(openRequest);
    const { pageNumber } = openRequest;
    // Left over from a move that never got here: the person came another way.
    if (openRequest === requestAtStart && pageNumber !== requestedPage) return;

    const viewer = viewerRootRef.current;
    // On small screens another tab hides the viewer. It cannot scroll then, so
    // the address asks again once it shows.
    const isViewerShown = (viewer?.getClientRects().length ?? 0) > 0;
    if (pageNumber !== null) {
      pageBeforeAddressRef.current =
        isViewerShown && pageNumber !== requestedPage ? pageNumber : null;
      setPageRequest({ pageNumber });
    }
    setAccepted({ request: openRequest, fileKey });
    window.requestAnimationFrame(() => {
      if (viewer) bringViewerIntoView(viewer);
    });
  }, [fileKey, openRequest, requestAtStart, requestedPage, viewerRootRef]);

  useEffect(() => {
    setMarks(NO_MARKS);
    const request = accepted?.request;
    if (!request?.marks) return;
    let isCurrent = true;
    request.marks
      .then((found) => {
        if (!isCurrent) return;
        const areas = toPageAreas(found);
        setMarks(areas);
        if (request.pageNumber === null && areas[0]) {
          setPageRequest({ pageNumber: areas[0].pageIndex + 1 });
        }
      })
      // Without marks the page still opens.
      .catch(() => undefined);
    return () => {
      isCurrent = false;
    };
  }, [accepted]);

  // Another file: the places belong to the one before.
  const isSameFile = accepted?.fileKey === fileKey;
  const shownMarks = isSameFile ? marks : NO_MARKS;
  const hasMarks = shownMarks.length > 0;

  // Back and Forward lead away from what the panel opened.
  useEffect(() => {
    if (!accepted) return;
    window.addEventListener("popstate", clearMarks);
    return () => window.removeEventListener("popstate", clearMarks);
  }, [accepted, clearMarks]);

  // A click on a page or Escape takes the marks away. Selecting text does not.
  useEffect(() => {
    if (!hasMarks) return;
    const handleClick = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!viewerRootRef.current?.contains(target)) return;
      if (!target.closest(".dk-pdf-scroll")) return;
      if (window.getSelection()?.isCollapsed === false) return;
      clearMarks();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") clearMarks();
    };
    document.addEventListener("click", handleClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("click", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [clearMarks, hasMarks, viewerRootRef]);

  return {
    pageRequest,
    marks: shownMarks,
    openedByPanel: accepted && isSameFile ? accepted.request : null,
    clearMarks,
  };
};
