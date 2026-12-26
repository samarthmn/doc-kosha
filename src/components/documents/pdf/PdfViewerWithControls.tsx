"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  Bookmark,
  CaretDown,
  CaretLeft,
  CaretRight,
  DotsThree,
  DownloadSimple,
  ListDashes,
  Minus,
  Paperclip,
  Plus,
  Printer,
  SidebarSimple,
} from "@phosphor-icons/react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import {
  MozillaPdfViewer,
  type MozillaPdfViewerHandle,
  type PdfPageRequest,
  type PdfViewerOverlay,
} from "@/components/documents/pdf/engine/MozillaPdfViewer";
import type {
  PdfFindRequest,
  PdfFindResult,
  PdfZoomValue,
} from "@/components/documents/pdf/engine/pdfViewerCore";
import { PdfAttachmentsPanel } from "@/components/documents/pdf/panels/PdfAttachmentsPanel";
import { PdfOutlinePanel } from "@/components/documents/pdf/panels/PdfOutlinePanel";
import { PdfThumbnailsPanel } from "@/components/documents/pdf/panels/PdfThumbnailsPanel";
import { PdfSearchPopover } from "@/components/documents/pdf/search/PdfSearchPopover";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  formatPublicPercent,
  type PublicMessages,
} from "@/modules/public-links/i18n";
import {
  usePublicLanguage,
  usePublicMessages,
} from "@/modules/public-links/PublicMessagesContext";
import type { PublicLanguage } from "@/modules/public-links/types";

type SidebarTab = "thumbnails" | "bookmarks" | "attachments";

type PdfLoadFailure = {
  name?: string;
  message?: string;
  status?: number;
};

type PdfViewerWithControlsProps = {
  fileUrl: string;
  theme: "light" | "dark";
  className?: string;
  overlays?: readonly PdfViewerOverlay[];
  initialZoom?: PdfZoomValue;
  pageRequest?: PdfPageRequest | null;
  smoothScroll?: boolean;
  renderLoader?: () => React.ReactElement;
  renderError: (error: PdfLoadFailure) => React.ReactElement;
  allowDownload?: boolean;
  onDownload?: () => void;
  onPrint?: () => void;
  onPageChange?: (event: { currentPage: number }) => void;
  onPageCountResolved?: (pageCount: number) => void;
};

const ZOOM_RATIOS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

const getZoomLevels = (
  messages: PublicMessages["viewer"]["pdf"],
  language: PublicLanguage,
): Array<{ label: string; value: PdfZoomValue }> => [
  ...ZOOM_RATIOS.map((value) => ({
    label: formatPublicPercent(value, language),
    value,
  })),
  { label: messages.pageFit, value: "fit-page" },
  { label: messages.pageWidth, value: "fit-width" },
  { label: messages.actualSize, value: "actual-size" },
];

// Below 640 px the toolbar keeps page navigation and zoom steps on screen and
// moves the rest into one "More actions" menu, so it fits a 360 px phone in
// every language.
const WIDE_ONLY = "hidden sm:inline-flex";

const isMacPlatform = (): boolean =>
  typeof navigator !== "undefined" &&
  /Mac|iPod|iPhone|iPad/.test(navigator.platform);

const PdfViewerWithControls: React.FC<PdfViewerWithControlsProps> = ({
  fileUrl,
  theme,
  className,
  overlays,
  initialZoom = "fit-page",
  pageRequest = null,
  smoothScroll,
  renderLoader,
  renderError,
  allowDownload = true,
  onDownload,
  onPrint,
  onPageChange,
  onPageCountResolved,
}) => {
  const { pdf: messages } = usePublicMessages().viewer;
  const language = usePublicLanguage();
  const zoomLevels = useMemo(
    () => getZoomLevels(messages, language),
    [messages, language],
  );
  const engineRef = useRef<MozillaPdfViewerHandle | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pointerInsideRef = useRef(false);

  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("thumbnails");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [findResult, setFindResult] = useState<PdfFindResult | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);

  const loadingNode = useMemo(() => renderLoader?.(), [renderLoader]);

  const handlePageChange = useCallback(
    (event: { currentPage: number }) => {
      const nextPage = event.currentPage + 1;
      setCurrentPage(nextPage);
      setPageInput(String(nextPage));
      onPageChange?.(event);
    },
    [onPageChange],
  );

  const handleDocumentLoad = useCallback(
    (document: PDFDocumentProxy) => {
      const nextPageCount = document.numPages || 0;
      setPdfDocument(document);
      setPageCount(nextPageCount);
      setCurrentPage(1);
      setPageInput("1");
      setRotation(0);
      if (nextPageCount > 0) onPageCountResolved?.(nextPageCount);
    },
    [onPageCountResolved],
  );

  // A new source invalidates the panels before the engine reports the next one.
  useEffect(() => {
    setPdfDocument(null);
    setPageCount(0);
    setCurrentPage(1);
    setPageInput("1");
    setRotation(0);
    setSearchOpen(false);
    setFindResult(null);
  }, [fileUrl]);

  const jumpToPage = useCallback((pageNumber: number) => {
    engineRef.current?.goToPage(pageNumber - 1);
  }, []);

  const handleFind = useCallback((request: PdfFindRequest) => {
    engineRef.current?.find(request);
  }, []);
  const handleDismissFind = useCallback(() => {
    engineRef.current?.dismissFind();
  }, []);
  const handleResetFindResult = useCallback(() => setFindResult(null), []);

  const handleJumpToPage = () => {
    const parsed = Number(pageInput);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setPageInput(String(currentPage));
      return;
    }
    const clamped = pageCount ? Math.min(pageCount, parsed) : parsed;
    setPageInput(String(clamped));
    jumpToPage(clamped);
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (allowDownload) return;
    const isPrint =
      (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p";
    if (isPrint) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  useEffect(() => {
    if (allowDownload) return;
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      const isPrint =
        (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p";
      if (isPrint) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", handleWindowKeyDown);
    };
  }, [allowDownload]);

  // Rebuilds the shortcuts the retired zoom/page-navigation/search plugins
  // registered on `document`, including their "pointer inside or focus inside
  // the viewer" gate.
  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const focusInside =
        document.activeElement instanceof Node &&
        root.contains(document.activeElement);
      if (!pointerInsideRef.current && !focusInside) return;

      const engine = engineRef.current;
      if (!engine) return;
      const isMac = isMacPlatform();
      const commandPressed = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey;
      const historyModifier =
        !event.shiftKey &&
        !event.ctrlKey &&
        ((event.altKey && !event.metaKey) ||
          (isMac && event.metaKey && !event.altKey));

      if (historyModifier && event.key === "ArrowLeft") {
        event.preventDefault();
        engine.historyBack();
        return;
      }
      if (historyModifier && event.key === "ArrowRight") {
        event.preventDefault();
        engine.historyForward();
        return;
      }

      if (!event.shiftKey && !event.altKey && commandPressed) {
        if (event.key === "f") {
          event.preventDefault();
          setSearchOpen(true);
          return;
        }
        if (event.key === "-") {
          event.preventDefault();
          engine.zoomOut();
          return;
        }
        if (event.key === "=") {
          event.preventDefault();
          engine.zoomIn();
          return;
        }
        if (event.key === "0") {
          event.preventDefault();
          engine.setZoom(1);
          return;
        }
      }

      const goNext =
        (event.altKey && event.key === "ArrowDown") ||
        (!event.shiftKey && !event.altKey && event.key === "PageDown");
      const goPrevious =
        (event.altKey && event.key === "ArrowUp") ||
        (!event.shiftKey && !event.altKey && event.key === "PageUp");
      if (goNext) {
        event.preventDefault();
        engine.nextPage();
        return;
      }
      if (goPrevious) {
        event.preventDefault();
        engine.previousPage();
      }
    };

    document.addEventListener("keydown", handleShortcut);
    return () => {
      document.removeEventListener("keydown", handleShortcut);
    };
  }, []);

  const rotateLeft = () => {
    engineRef.current?.rotateCounterclockwise();
    setRotation((current) => (current + 270) % 360);
  };
  const rotateRight = () => {
    engineRef.current?.rotateClockwise();
    setRotation((current) => (current + 90) % 360);
  };

  const disablePrev = currentPage <= 1;
  const disableNext = pageCount > 0 ? currentPage >= pageCount : true;

  const handleSelectPageFromPanel = useCallback(
    (pageNumber: number) => {
      jumpToPage(pageNumber);
      setMobileSidebarOpen(false);
    },
    [jumpToPage],
  );

  const sidebarContent = (
    <Tabs
      value={sidebarTab}
      onValueChange={(next) => setSidebarTab(next as SidebarTab)}
      className="dk-pdf-sidebar flex h-full flex-col"
    >
      <TabsList className="mx-3 mt-3 grid h-auto grid-cols-3">
        <TabsTrigger value="thumbnails" className="gap-1.5 text-xs">
          <ListDashes aria-hidden className="h-3.5 w-3.5" />
          {messages.pages}
        </TabsTrigger>
        <TabsTrigger value="bookmarks" className="gap-1.5 text-xs">
          <Bookmark aria-hidden className="h-3.5 w-3.5" />
          {messages.outline}
        </TabsTrigger>
        <TabsTrigger value="attachments" className="gap-1.5 text-xs">
          <Paperclip aria-hidden className="h-3.5 w-3.5" />
          {messages.files}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="thumbnails" className="flex-1 overflow-auto p-3">
        <PdfThumbnailsPanel
          document={pdfDocument}
          pageCount={pageCount}
          currentPage={currentPage}
          rotation={rotation}
          onSelectPage={handleSelectPageFromPanel}
        />
      </TabsContent>
      <TabsContent value="bookmarks" className="flex-1 overflow-auto p-3">
        <PdfOutlinePanel
          document={pdfDocument}
          onSelectPage={handleSelectPageFromPanel}
        />
      </TabsContent>
      <TabsContent value="attachments" className="flex-1 overflow-auto p-3">
        <PdfAttachmentsPanel document={pdfDocument} />
      </TabsContent>
    </Tabs>
  );

  return (
    <div
      ref={rootRef}
      className={cn(
        "flex h-full min-h-0 w-full flex-col overflow-hidden rounded-lg bg-muted/25",
        className,
      )}
      data-export-allowed={allowDownload ? "true" : "false"}
      onKeyDown={handleKeyDown}
      onPointerEnter={() => {
        pointerInsideRef.current = true;
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
      }}
    >
      <div
        data-dk-pdf-toolbar=""
        className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/70 bg-[var(--dk-surface-overlay)] px-2 py-1.5 [box-shadow:var(--dk-shadow-card)] sm:gap-2"
      >
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 lg:hidden"
            onClick={() => setMobileSidebarOpen(true)}
            aria-label={messages.openSidebar}
          >
            <SidebarSimple aria-hidden className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="hidden h-8 w-8 lg:inline-flex"
            onClick={() => setSidebarOpen((prev) => !prev)}
            aria-label={
              sidebarOpen ? messages.hideSidebar : messages.showSidebar
            }
          >
            <SidebarSimple aria-hidden className="h-4 w-4" />
          </Button>
          <PdfSearchPopover
            open={searchOpen}
            onOpenChange={setSearchOpen}
            result={findResult}
            onFind={handleFind}
            onDismiss={handleDismissFind}
            onResetResult={handleResetFindResult}
          />
        </div>

        <Separator orientation="vertical" className="hidden h-6 sm:block" />

        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => engineRef.current?.previousPage()}
            disabled={disablePrev}
            aria-label={messages.previousPage}
          >
            <CaretLeft aria-hidden className="h-4 w-4" />
          </Button>
          <div className="flex items-center gap-1 text-xs">
            <input
              value={pageInput}
              onChange={(event) => setPageInput(event.target.value)}
              onBlur={handleJumpToPage}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  handleJumpToPage();
                }
              }}
              inputMode="numeric"
              className="h-7 w-10 rounded border border-input bg-card px-2 text-center text-xs outline-none focus-visible:border-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid"
              aria-label={messages.currentPage}
            />
            <span className="text-muted-foreground">/</span>
            <span className="text-muted-foreground">
              {pageCount > 0 ? pageCount : "—"}
            </span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => engineRef.current?.nextPage()}
            disabled={disableNext}
            aria-label={messages.nextPage}
          >
            <CaretRight aria-hidden className="h-4 w-4" />
          </Button>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => engineRef.current?.zoomOut()}
            aria-label={messages.zoomOut}
          >
            <Minus aria-hidden className="h-4 w-4" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn("h-8 gap-1 px-2 text-xs", WIDE_ONLY)}
                aria-label={`${messages.zoomLevel} ${formatPublicPercent(scale, language)}`}
              >
                <span>{formatPublicPercent(scale, language)}</span>
                <CaretDown aria-hidden className="h-3 w-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[160px]">
              {zoomLevels.map((level) => (
                <DropdownMenuItem
                  key={level.label}
                  onSelect={() => engineRef.current?.setZoom(level.value)}
                >
                  {level.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => engineRef.current?.zoomIn()}
            aria-label={messages.zoomIn}
          >
            <Plus aria-hidden className="h-4 w-4" />
          </Button>

          <Separator
            orientation="vertical"
            className="mx-1 hidden h-6 sm:block"
          />

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("h-8 w-8", WIDE_ONLY)}
            onClick={rotateLeft}
            aria-label={messages.rotateLeft}
          >
            <ArrowCounterClockwise aria-hidden className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("h-8 w-8", WIDE_ONLY)}
            onClick={rotateRight}
            aria-label={messages.rotateRight}
          >
            <ArrowClockwise aria-hidden className="h-4 w-4" />
          </Button>

          {allowDownload && onDownload ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn("h-8 w-8", WIDE_ONLY)}
              onClick={onDownload}
              aria-label={messages.download}
            >
              <DownloadSimple aria-hidden className="h-4 w-4" />
            </Button>
          ) : null}
          {allowDownload && onPrint ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn("h-8 w-8", WIDE_ONLY)}
              onClick={onPrint}
              aria-label={messages.print}
            >
              <Printer aria-hidden className="h-4 w-4" />
            </Button>
          ) : null}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 sm:hidden"
                aria-label={messages.moreActions}
              >
                <DotsThree aria-hidden className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[180px]">
              {zoomLevels.map((level) => (
                <DropdownMenuItem
                  key={level.label}
                  onSelect={() => engineRef.current?.setZoom(level.value)}
                >
                  {level.label}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={rotateLeft}>
                <ArrowCounterClockwise aria-hidden className="h-4 w-4" />
                {messages.rotateLeft}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={rotateRight}>
                <ArrowClockwise aria-hidden className="h-4 w-4" />
                {messages.rotateRight}
              </DropdownMenuItem>
              {allowDownload && onDownload ? (
                <DropdownMenuItem onSelect={onDownload}>
                  <DownloadSimple aria-hidden className="h-4 w-4" />
                  {messages.download}
                </DropdownMenuItem>
              ) : null}
              {allowDownload && onPrint ? (
                <DropdownMenuItem onSelect={onPrint}>
                  <Printer aria-hidden className="h-4 w-4" />
                  {messages.print}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {sidebarOpen ? (
          <aside className="hidden w-64 shrink-0 border-r border-border/70 bg-[var(--dk-surface-raised)] lg:flex">
            {sidebarContent}
          </aside>
        ) : null}
        <div className="min-w-0 flex-1">
          <MozillaPdfViewer
            ref={engineRef}
            file={fileUrl}
            className={theme === "dark" ? "bg-background" : undefined}
            initialZoom={initialZoom}
            pageRequest={pageRequest}
            overlays={overlays}
            smoothScroll={smoothScroll !== false}
            loading={loadingNode}
            renderError={renderError}
            onDocumentLoad={handleDocumentLoad}
            onPageChange={handlePageChange}
            onScaleChange={(event) => setScale(event.scale)}
            onFindResult={setFindResult}
          />
        </div>
      </div>

      <Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
        <SheetContent
          side="left"
          className="bg-[var(--dk-surface-overlay)] p-0"
        >
          <SheetHeader className="border-b border-border px-4 py-3">
            <SheetTitle>{messages.documentNavigation}</SheetTitle>
          </SheetHeader>
          <div className="h-[calc(100dvh-4.5rem)]">{sidebarContent}</div>
        </SheetContent>
      </Sheet>
    </div>
  );
};

export default PdfViewerWithControls;
