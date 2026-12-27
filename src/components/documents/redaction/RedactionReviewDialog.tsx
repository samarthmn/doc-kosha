"use client";

import type {
  ExtensionRedactionReviewDialogProps,
  ExtensionRedactionReviewView,
} from "@dockosha/extension-api";
import Link from "next/link";
import { useRouter } from "next/navigation";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CheckCircle,
  CircleNotch,
  ListChecks,
  ShieldCheck,
  WarningCircle,
  X,
} from "@phosphor-icons/react";

import { useInternalDocumentViewer } from "@/components/documents/internal/InternalDocumentViewerContext";
import type { PdfViewerOverlay } from "@/components/documents/pdf/engine/MozillaPdfViewer";
import {
  ApplySuggestionsQuestions,
  useApplySuggestions,
} from "@/components/documents/redaction/applySuggestions";
import { useSuggestionMarks } from "@/components/documents/redaction/suggestionMarks";
import { SuggestionKinds } from "@/components/documents/redaction/SuggestionKinds";
import { UncheckedPagesNote } from "@/components/documents/redaction/UncheckedPagesNote";
import {
  isActionableSet,
  LISTED_SETS_MAX,
  useRedactionSuggestions,
  type RedactionSuggestion,
  type RedactionSuggestionSet,
} from "@/components/documents/redaction/useRedactionSuggestions";
import Viewer from "@/components/documents/Viewer";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Skeleton } from "@/components/ui/skeleton";
import { announceFilesChanged } from "@/extensions/panel";
import { showSuccess } from "@/lib/toast";
import {
  getDocumentsClientCacheKey,
  invalidateDocumentsClientCache,
} from "@/modules/documents/clientCache";

/** From here on the page stands beside the text and the list. */
const WIDE = "(min-width: 1024px)";

const subscribeToWidth = (onChange: () => void) => {
  const query = window.matchMedia(WIDE);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};

const useIsWide = (): boolean =>
  useSyncExternalStore(
    subscribeToWidth,
    () => window.matchMedia(WIDE).matches,
    () => false,
  );

const NO_SUGGESTIONS: readonly RedactionSuggestion[] = [];

const countPlaces = (count: number): string =>
  count === 1 ? "1 place" : `${count} places`;

/** Why a set cannot be reviewed any more. */
const SetNote: React.FC<{
  icon: React.ReactNode;
  children: React.ReactNode;
}> = ({ icon, children }) => (
  <div
    role="note"
    className="flex items-start gap-2 rounded border border-border/65 bg-background/20 p-3 text-sm"
  >
    {icon}
    <div className="min-w-0 space-y-2">{children}</div>
  </div>
);

type DialogBodyProps = {
  view: ExtensionRedactionReviewView;
  onApplied: ExtensionRedactionReviewDialogProps["onApplied"];
  onOpenChange: (open: boolean) => void;
  onSavingChange: (isSaving: boolean) => void;
};

const DialogBody: React.FC<DialogBodyProps> = ({
  view,
  onApplied,
  onOpenChange,
  onSavingChange,
}) => {
  const { doc, workspaceId, refreshDoc } = useInternalDocumentViewer();
  const router = useRouter();
  const isWide = useIsWide();
  const isReview = view.kind === "review";
  const requestKey = view.kind === "review" ? view.requestKey : null;
  const dataRoomId = doc.data_room_id ?? null;
  const redactionPath = dataRoomId
    ? `/data-rooms/${dataRoomId}/documents/redaction/${doc.id}`
    : `/documents/redaction/${doc.id}`;

  const controller = useRedactionSuggestions({
    workspaceId,
    documentId: doc.id,
    enabled: isReview,
    readKey: requestKey ?? "",
    // Somebody may have replaced the file since this page was opened.
    beforeLoad: refreshDoc,
    toastErrors: false,
  });
  const { state, reload, pendingIds, reviewError } = controller;
  // Applied from here: the list on the screen is from before.
  const [justApplied, setJustApplied] = useState<{
    setId: string;
    at: string;
  } | null>(null);

  const handleApplied = useCallback(
    (set: RedactionSuggestionSet) => {
      setJustApplied({ setId: set.id, at: new Date().toISOString() });
      const cacheKey = getDocumentsClientCacheKey(dataRoomId);
      if (cacheKey) invalidateDocumentsClientCache(cacheKey);
      void refreshDoc();
      announceFilesChanged();
      // The pages kept for Back still have the replaced file.
      router.refresh();
      showSuccess("Document redacted and replaced successfully.");
      onApplied?.({ setId: set.id });
      onOpenChange(false);
    },
    [dataRoomId, onApplied, onOpenChange, refreshDoc, router],
  );
  const { askToApply, applyingSetId, applyError, setApplyButton, questions } =
    useApplySuggestions({
      workspaceId,
      reload,
      onApplied: handleApplied,
      toastErrors: false,
    });
  const isApplying = applyingSetId !== null;
  useEffect(() => {
    onSavingChange(isApplying);
    return () => onSavingChange(false);
  }, [isApplying, onSavingChange]);

  const ready = isReview && state.kind === "ready" ? state : null;
  const listedSet =
    ready === null
      ? null
      : ((requestKey === null
          ? ready.sets[0]
          : ready.sets.find((listed) => listed.requestKey === requestKey)) ??
        null);
  const set =
    listedSet !== null && listedSet.id === justApplied?.setId
      ? { ...listedSet, appliedAt: listedSet.appliedAt ?? justApplied.at }
      : listedSet;
  // The marks belong to one file. When the viewer shows another one, nothing
  // is marked and nothing can be approved.
  const showsOtherFile =
    ready !== null &&
    ready.storagePath !== doc.storage_path &&
    (set === null || set.appliedAt === null);
  const isOpenSet =
    set !== null && !set.outOfDate && set.appliedAt === null && !showsOtherFile;

  const {
    focusedSuggestionId,
    showSuggestion,
    renderMarks,
    viewerContainerRef,
  } = useSuggestionMarks(isOpenSet ? set.suggestions : NO_SUGGESTIONS);
  const overlays = useMemo<readonly PdfViewerOverlay[]>(
    () => [
      {
        id: "dk-redaction-review",
        layer: "over-text",
        renderPageOverlay: renderMarks,
      },
    ],
    [renderMarks],
  );

  const approvedCount =
    set?.suggestions.filter(({ state: review }) => review === "approved")
      .length ?? 0;
  const rejectedCount =
    set?.suggestions.filter(({ state: review }) => review === "rejected")
      .length ?? 0;
  const canApply = isOpenSet && isActionableSet(set) && approvedCount > 0;
  const isSavingReview =
    set?.suggestions.some(({ id }) => pendingIds.has(id)) ?? false;
  const problem = applyError ?? reviewError;

  const renderSet = (shown: RedactionSuggestionSet) => (
    <>
      {shown.appliedAt !== null ? (
        <SetNote
          icon={
            <CheckCircle
              className="mt-0.5 size-4 shrink-0 text-primary"
              aria-hidden="true"
            />
          }
        >
          <p>The approved places were already removed from this document.</p>
        </SetNote>
      ) : shown.outOfDate ? (
        <SetNote
          icon={
            <WarningCircle
              className="mt-0.5 size-4 shrink-0 text-destructive"
              aria-hidden="true"
            />
          }
        >
          <p>
            The document changed after these suggestions were made. They are not
            marked on the pages and cannot be applied.
          </p>
        </SetNote>
      ) : shown.applying && !isApplying ? (
        <SetNote
          icon={
            <CircleNotch
              className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
              aria-hidden="true"
            />
          }
        >
          <p>These suggestions are being applied right now.</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void reload()}
          >
            Check again
          </Button>
        </SetNote>
      ) : null}
      <UncheckedPagesNote set={shown} />
      {shown.suggestions.length > 0 ? (
        <>
          <div className="space-y-0.5">
            <p className="text-sm font-medium">
              {countPlaces(shown.suggestions.length)}
            </p>
            {/* Announced after each review. */}
            <p className="text-xs text-muted-foreground" role="status">
              {approvedCount} approved · {rejectedCount} rejected ·{" "}
              {shown.suggestions.length - approvedCount - rejectedCount} open
            </p>
          </div>
          <SuggestionKinds
            set={shown}
            controller={controller}
            focusedSuggestionId={focusedSuggestionId}
            canShow={isOpenSet}
            disabled={isApplying}
            onShowSuggestion={showSuggestion}
          />
          {isOpenSet ? (
            <p className="hidden text-xs text-muted-foreground lg:block">
              Keys: ↑ ↓ move, Enter shows, A approves, R rejects, U undoes.
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing was suggested.</p>
      )}
    </>
  );

  const renderReview = () => {
    if (state.kind === "loading") {
      return (
        <div className="space-y-2" aria-busy="true" role="status">
          <span className="sr-only">Loading suggestions…</span>
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      );
    }
    if (state.kind === "error") {
      return (
        <InlineError
          title="Suggestions unavailable"
          description={state.message}
          onRetry={() => void reload()}
        />
      );
    }
    if (showsOtherFile) {
      return (
        <InlineError
          title="The document just changed"
          description="Load it again to see which suggestions belong to it."
          onRetry={() => void reload()}
        />
      );
    }
    if (set === null) {
      // The list is cut at its end, so a missing set can be an older one.
      const canBeOlder =
        requestKey !== null && state.sets.length >= LISTED_SETS_MAX;
      return (
        <EmptyState
          variant="bare"
          compact
          icon={
            <ListChecks className="h-6 w-6 text-muted-foreground" aria-hidden />
          }
          title={canBeOlder ? "Suggestions not listed" : "Nothing found"}
          description={
            canBeOlder
              ? "Newer suggestions were made for this document since."
              : "Sensitive details can still be in this document. Read it before you share it."
          }
        />
      );
    }
    return renderSet(set);
  };

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain lg:grid lg:grid-cols-[minmax(0,1fr)_24rem] lg:overflow-hidden">
        {isReview || isWide ? (
          <div
            ref={viewerContainerRef}
            className="flex h-[50dvh] min-h-72 flex-col overflow-hidden border-b border-border/70 p-3 lg:h-auto lg:min-h-0 lg:border-r lg:border-b-0 lg:p-4"
          >
            <Viewer
              doc={doc}
              accessMode="authenticated"
              trackViewEvent={false}
              className="h-full min-h-0 w-full flex-1"
              pdfOverlays={overlays}
            />
          </div>
        ) : null}
        <div className="min-h-0 space-y-4 p-4 lg:overflow-y-auto lg:overscroll-contain">
          {view.kind === "review" ? (
            <>
              {view.notes}
              {renderReview()}
            </>
          ) : (
            view.content
          )}
        </div>
      </div>

      {isReview ? (
        <div className="flex shrink-0 flex-col gap-3 border-t border-border/70 px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:flex-row md:items-center md:justify-between md:pb-3">
          <div className="min-w-0 text-xs text-muted-foreground">
            {problem ? (
              <p role="alert" className="text-sm text-destructive">
                {problem}
              </p>
            ) : (
              <p>
                Suggestions can miss details. Read the document before you share
                it.
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            {isApplying ? null : (
              <Button asChild variant="outline">
                <Link href={redactionPath}>Redact by hand</Link>
              </Button>
            )}
            {set !== null && isOpenSet && set.suggestions.length > 0 ? (
              <Button
                ref={(element) => setApplyButton(set.id, element)}
                type="button"
                // Not `disabled`: it keeps the focus while it saves.
                aria-disabled={!canApply || isApplying || isSavingReview}
                className="aria-disabled:cursor-default! aria-disabled:opacity-[var(--dk-disabled-opacity)]"
                onClick={() => {
                  if (canApply && !isApplying && !isSavingReview) {
                    askToApply(set);
                  }
                }}
              >
                {isApplying ? (
                  <CircleNotch
                    className="motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <ShieldCheck aria-hidden="true" />
                )}
                {isApplying ? "Applying…" : `Apply ${approvedCount} approved`}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <ApplySuggestionsQuestions
        questions={questions}
        keepsPreviousVersion={ready?.keepsPreviousVersion ?? false}
      />
    </>
  );
};

/**
 * The redaction review as a dialog on the document's own page. The app lends
 * it to an add-on through the slot `document.redaction-actions`. It takes the
 * document from `useInternalDocumentViewer`, so it works only there.
 *
 * Marks, review, questions and the server's rules are those of the redaction
 * page. On a wide screen the document stands beside every view; on a small one
 * the dialog fills the screen and shows the document with the suggestions.
 */
export const RedactionReviewDialog: React.FC<
  ExtensionRedactionReviewDialogProps
> = ({
  open,
  onOpenChange,
  title,
  icon: Icon,
  introduction,
  view,
  onApplied,
}) => {
  const [isSaving, setIsSaving] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && isSaving) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="h-dvh max-h-none w-full max-w-none gap-0 overflow-hidden rounded-none p-0 md:h-[min(56rem,calc(100dvh-2rem))] md:w-[94vw] md:max-w-6xl md:rounded-[14px]"
        {...(introduction ? {} : { "aria-describedby": undefined })}
        onOpenAutoFocus={(event) => {
          // The dialog itself, so that its title and text are read first.
          event.preventDefault();
          openerRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          if (event.currentTarget instanceof HTMLElement) {
            event.currentTarget.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          // It opens without a trigger, so it gives the focus back itself.
          event.preventDefault();
          if (openerRef.current?.isConnected) openerRef.current.focus();
        }}
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-border/70 px-4 pt-[calc(1rem+env(safe-area-inset-top))] pb-3 md:pt-4">
          <div className="min-w-0 flex-1 space-y-1">
            <DialogTitle className="flex items-center gap-2">
              {Icon ? <Icon className="size-5 shrink-0" /> : null}
              {title}
            </DialogTitle>
            {introduction ? (
              <DialogDescription asChild>
                <div>{introduction}</div>
              </DialogDescription>
            ) : null}
          </div>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="-mt-1 -mr-1 aria-disabled:opacity-[var(--dk-disabled-opacity)]"
              aria-label="Close"
              aria-disabled={isSaving}
            >
              <X aria-hidden="true" />
            </Button>
          </DialogClose>
        </div>
        <DialogBody
          view={view}
          onApplied={onApplied}
          onOpenChange={onOpenChange}
          onSavingChange={setIsSaving}
        />
      </DialogContent>
    </Dialog>
  );
};
