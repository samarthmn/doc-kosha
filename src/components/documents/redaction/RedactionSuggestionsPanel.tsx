"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowCounterClockwise,
  Check,
  CircleNotch,
  Eye,
  ListChecks,
  ShieldCheck,
  WarningCircle,
  X,
} from "@phosphor-icons/react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { showError } from "@/lib/toast";
import { formatPageList } from "@/modules/documents/pageList";

// Review of redaction suggestions beside the redaction studio (Pre-AI item
// 21). Each suggestion is a region on one page; the studio draws them on the
// document, and this panel lists them so a person can show each on its page
// and approve or reject them one by one. Only approved regions are applied,
// on the server, through the same redaction engine as the studio, and the
// server refuses to save a result in which text is still readable inside an
// approved region. A region that touches a picture removes all of it, so the
// server first asks to confirm that. A set made for an earlier version of the
// document is shown as out of date and cannot be reviewed or applied. Pages
// nothing was looked for on stand above the suggestions, so that nobody takes
// them for clean.

export type SuggestionState = "pending" | "approved" | "rejected";

export type SuggestionRegion = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type RedactionSuggestion = {
  id: string;
  pageIndex: number;
  region: SuggestionRegion;
  label: string;
  state: SuggestionState;
  reviewedAt: string | null;
};

export type RedactionSuggestionSet = {
  id: string;
  documentId: string;
  versionRef: string;
  source: string;
  /** Null for a set stored before it was kept. */
  pageCount: number | null;
  /** Zero-based. */
  uncheckedPages: number[];
  createdAt: string;
  appliedAt: string | null;
  appliedVersionRef: string | null;
  applying: boolean;
  outOfDate: boolean;
  suggestions: RedactionSuggestion[];
};

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; versionRef: string; sets: RedactionSuggestionSet[] };

type ApiError = {
  error?: string;
  code?: string;
  areas?: string;
  pages?: number[];
  warnings?: string[];
};

const SUGGESTIONS_PATH = "/api/documents/redaction/suggestions";

/** A link to the redaction page can end in this and lead to the list. */
const PANEL_ID = "suggested-redactions";

const readError = async (response: Response, fallback: string) => {
  const payload = (await response.json().catch(() => null)) as ApiError | null;
  return {
    message: payload?.error || fallback,
    code: payload?.code ?? null,
    areas: payload?.areas ?? "",
    pages: payload?.pages ?? [],
    warnings: payload?.warnings ?? [],
  };
};

/** A set that can still be reviewed and applied. */
export const isActionableSet = (set: RedactionSuggestionSet): boolean =>
  !set.outOfDate && set.appliedAt === null && !set.applying;

/**
 * Loads a document's suggestion sets and reviews them. The studio owns the
 * state so it can draw the regions on the document.
 */
export const useRedactionSuggestions = (params: {
  workspaceId: string;
  documentId: string;
  enabled: boolean;
}) => {
  const { workspaceId, documentId, enabled } = params;
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setState((previous) =>
      previous.kind === "ready" ? previous : { kind: "loading" },
    );
    try {
      const query = new URLSearchParams({ workspaceId, documentId });
      const response = await fetch(`${SUGGESTIONS_PATH}?${query}`, {
        credentials: "include",
        cache: "no-store",
      });
      if (request !== requestRef.current) return;
      if (!response.ok) {
        const failure = await readError(
          response,
          "The suggestions could not be loaded.",
        );
        setState({ kind: "error", message: failure.message });
        return;
      }
      const payload = (await response.json()) as {
        versionRef: string;
        sets: RedactionSuggestionSet[];
      };
      setState({
        kind: "ready",
        versionRef: payload.versionRef,
        sets: payload.sets,
      });
    } catch {
      if (request !== requestRef.current) return;
      setState({
        kind: "error",
        message: "The suggestions could not be loaded. Check your connection.",
      });
    }
  }, [documentId, workspaceId]);

  useEffect(() => {
    if (!enabled) return;
    void load();
  }, [enabled, load]);

  const review = useCallback(
    async (suggestionId: string, next: SuggestionState): Promise<void> => {
      setPendingIds((previous) => new Set(previous).add(suggestionId));
      try {
        const response = await fetch(SUGGESTIONS_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            action: "review",
            workspaceId,
            suggestionId,
            state: next,
          }),
        });
        if (!response.ok) {
          const failure = await readError(
            response,
            "The review could not be saved.",
          );
          showError(failure.message);
          if (
            failure.code === "VERSION_CHANGED" ||
            failure.code === "SUGGESTIONS_APPLIED" ||
            failure.code === "SUGGESTIONS_BUSY"
          ) {
            void load();
          }
          return;
        }
        const payload = (await response.json()) as {
          set: RedactionSuggestionSet;
        };
        setState((previous) =>
          previous.kind === "ready"
            ? {
                ...previous,
                sets: previous.sets.map((set) =>
                  set.id === payload.set.id ? payload.set : set,
                ),
              }
            : previous,
        );
      } catch {
        showError("The review could not be saved. Check your connection.");
      } finally {
        setPendingIds((previous) => {
          const nextIds = new Set(previous);
          nextIds.delete(suggestionId);
          return nextIds;
        });
      }
    },
    [load, workspaceId],
  );

  return { state, reload: load, review, pendingIds };
};

export type RedactionSuggestionsController = ReturnType<
  typeof useRedactionSuggestions
>;

/**
 * What the person has confirmed so far, each as the question named it. The
 * server compares it with what it would ask now.
 */
type ApplyConsent = {
  picturesConfirmed?: { areas: string; pages: number[] };
  warningsAccepted?: { areas: string; warnings: string[] };
};

/** `areas` stands for the file and the approved areas the question is about. */
type Asked = { areas: string } & (
  | { kind: "warning"; message: string; warnings: string[] }
  | { kind: "pictures"; pages: number[] }
);

type ApplyOutcome = { kind: "applied" } | Asked | { kind: "failed" };

/** A question the server asked before it saves. */
type ApplyQuestion = Asked & {
  set: RedactionSuggestionSet;
  consent: ApplyConsent;
  /** The approved areas are not the ones of the question before. */
  areasChanged: boolean;
};

const SOURCE_LABEL: Partial<Record<string, string>> = {
  ai: "Suggested by DocKosha AI",
  synthetic: "Test suggestions",
};

const STATE_LABEL: Record<SuggestionState, string> = {
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
};

const formatCreatedAt = (value: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
};

/** The question before applying: what happens to the file it replaces. */
export const describeSuggestionsApply = (
  keepsPreviousVersion: boolean,
): string =>
  [
    "The approved regions are removed from the PDF and the redacted file replaces the current document.",
    keepsPreviousVersion
      ? "The previous file stays in version history."
      : "Your plan has no version history, so the previous file is deleted and this can't be undone.",
    "Nothing is saved if any text can still be read inside an approved region.",
  ].join(" ");

/** The question before a whole picture goes. */
export const describePictureRemoval = (pages: readonly number[]): string =>
  [
    `An approved region touches a picture on ${formatPageList(pages) || "a page"}, or this can't be ruled out.`,
    "A picture can't be cut: all of it is removed, also the part outside the region.",
    "Nothing has been saved yet.",
  ].join(" ");

/** "1 page was not checked" */
export const describeUncheckedCount = (count: number): string =>
  count === 1 ? "1 page was not checked" : `${count} pages were not checked`;

/** What nobody may conclude from the pages without suggestions. */
export const describeCheckedPages = (
  set: Pick<
    RedactionSuggestionSet,
    "pageCount" | "uncheckedPages" | "suggestions"
  >,
): string => {
  if (set.pageCount !== null && set.uncheckedPages.length >= set.pageCount) {
    return "No page of this document was checked completely.";
  }
  return set.suggestions.length === 0
    ? "On the other pages nothing was suggested. Something can still be missed there, so read them too."
    : "Something can be missed on the other pages, so read them too.";
};

/** Longer lists scroll in their own box. */
const LONG_PAGE_LIST = 240;

const UncheckedPagesNote: React.FC<{ set: RedactionSuggestionSet }> = ({
  set,
}) => {
  if (set.uncheckedPages.length === 0) return null;
  const pages = formatPageList(set.uncheckedPages);
  const isLong = pages.length > LONG_PAGE_LIST;
  return (
    <div
      role="note"
      data-testid="redaction-unchecked-pages"
      className="flex items-start gap-2 rounded bg-destructive/[0.06] p-3"
    >
      <WarningCircle
        size={18}
        className="mt-0.5 shrink-0 text-destructive"
        aria-hidden="true"
      />
      <div className="min-w-0 space-y-1 text-xs">
        <p className="text-sm font-medium">
          Not checked: {set.uncheckedPages.length === 1 ? pages : null}
          {set.uncheckedPages.length > 1
            ? `${set.uncheckedPages.length} pages`
            : null}
        </p>
        {set.uncheckedPages.length > 1 ? (
          <p
            className={cn(
              "break-words",
              isLong &&
                "max-h-24 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            {...(isLong
              ? {
                  tabIndex: 0,
                  role: "group",
                  "aria-label": "Pages not checked",
                }
              : {})}
          >
            {pages.charAt(0).toUpperCase() + pages.slice(1)}
          </p>
        ) : null}
        <p className="text-muted-foreground">
          Nobody looked for sensitive content there, for example because the
          page is a scan. It may still be on{" "}
          {set.uncheckedPages.length === 1 ? "this page" : "these pages"}. Read{" "}
          {set.uncheckedPages.length === 1 ? "it" : "them"} yourself before you
          share the document.
        </p>
        <p className="text-muted-foreground">{describeCheckedPages(set)}</p>
      </div>
    </div>
  );
};

type RedactionSuggestionsPanelProps = {
  workspaceId: string;
  controller: RedactionSuggestionsController;
  focusedSuggestionId: string | null;
  onShowSuggestion: (suggestion: RedactionSuggestion) => void;
  /** False on a plan without version history: the old file is deleted. */
  keepsPreviousVersion: boolean;
  /** Another save of the document is running in the studio. */
  disabled?: boolean;
  onApplied: () => void;
};

export const RedactionSuggestionsPanel: React.FC<
  RedactionSuggestionsPanelProps
> = ({
  workspaceId,
  controller,
  focusedSuggestionId,
  onShowSuggestion,
  keepsPreviousVersion,
  disabled = false,
  onApplied,
}) => {
  const { state, reload, review, pendingIds } = controller;
  const [confirmSet, setConfirmSet] = useState<RedactionSuggestionSet | null>(
    null,
  );
  // The question stays while its dialog closes, so its words do not change.
  const [question, setQuestion] = useState<ApplyQuestion | null>(null);
  const [isQuestionOpen, setIsQuestionOpen] = useState(false);
  const [applyingSetId, setApplyingSetId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const applyButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const askedSetIdRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  // The browser looks for the target of the link while the page still loads,
  // and on a phone the list stands below the document.
  const isLoaded = state.kind !== "loading";
  useEffect(() => {
    if (isLoaded && window.location.hash === `#${PANEL_ID}`) {
      cardRef.current?.scrollIntoView();
    }
  }, [isLoaded]);

  // The dialogs open without a trigger, so closing one has no button to give
  // the focus back to.
  const returnFocusToApply = useCallback((event: Event) => {
    const button = askedSetIdRef.current
      ? applyButtonRefs.current.get(askedSetIdRef.current)
      : undefined;
    if (!button) return;
    event.preventDefault();
    button.focus();
  }, []);

  const apply = useCallback(
    async (
      set: RedactionSuggestionSet,
      consent: ApplyConsent,
    ): Promise<ApplyOutcome> => {
      setApplyingSetId(set.id);
      setApplyError(null);
      try {
        const response = await fetch(SUGGESTIONS_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            action: "apply",
            workspaceId,
            setId: set.id,
            versionRef: set.versionRef,
            ...consent,
          }),
        });
        if (!response.ok) {
          const failure = await readError(
            response,
            "The suggestions could not be applied. Nothing was saved.",
          );
          if (failure.code === "REDACTION_WARNING") {
            return {
              kind: "warning",
              areas: failure.areas,
              message: failure.message,
              warnings: failure.warnings,
            };
          }
          if (failure.code === "PICTURE_WILL_BE_REMOVED") {
            return {
              kind: "pictures",
              areas: failure.areas,
              pages: failure.pages,
            };
          }
          setApplyError(failure.message);
          showError(failure.message);
          void reload();
          return { kind: "failed" };
        }
        onApplied();
        return { kind: "applied" };
      } catch {
        const message =
          "The connection was lost, so it is not certain whether the redacted document was saved. Reload the page to see.";
        setApplyError(message);
        showError(message);
        void reload();
        return { kind: "failed" };
      } finally {
        setApplyingSetId(null);
      }
    },
    [onApplied, reload, workspaceId],
  );

  const runApply = useCallback(
    async (set: RedactionSuggestionSet, consent: ApplyConsent) => {
      const outcome = await apply(set, consent);
      if (outcome.kind === "warning" || outcome.kind === "pictures") {
        const areasChanged = [
          consent.picturesConfirmed,
          consent.warningsAccepted,
        ].some((yes) => yes !== undefined && yes.areas !== outcome.areas);
        setQuestion({ set, consent, areasChanged, ...outcome });
        setIsQuestionOpen(true);
        // Somebody else reviewed meanwhile: show what is approved now.
        if (areasChanged) void reload();
      } else if (outcome.kind === "failed") {
        // The button was disabled meanwhile, which takes the focus off it.
        window.requestAnimationFrame(() => {
          if (document.activeElement !== document.body) return;
          applyButtonRefs.current.get(set.id)?.focus();
        });
      }
    },
    [apply, reload],
  );

  const focusRow = useCallback((id: string | undefined) => {
    if (!id) return;
    rowRefs.current.get(id)?.focus();
  }, []);

  const handleRowKeyDown = useCallback(
    (
      event: React.KeyboardEvent<HTMLLIElement>,
      set: RedactionSuggestionSet,
      index: number,
    ) => {
      if (event.target !== event.currentTarget) return;
      const suggestion = set.suggestions[index];
      if (!suggestion) return;
      const actionable = isActionableSet(set) && !disabled;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusRow(set.suggestions[index + 1]?.id);
          return;
        case "ArrowUp":
          event.preventDefault();
          focusRow(set.suggestions[index - 1]?.id);
          return;
        case "Home":
          event.preventDefault();
          focusRow(set.suggestions[0]?.id);
          return;
        case "End":
          event.preventDefault();
          focusRow(set.suggestions[set.suggestions.length - 1]?.id);
          return;
        case "Enter":
        case " ":
          event.preventDefault();
          if (!set.outOfDate) onShowSuggestion(suggestion);
          return;
        case "a":
        case "A":
          if (!actionable || pendingIds.has(suggestion.id)) return;
          event.preventDefault();
          void review(suggestion.id, "approved");
          return;
        case "r":
        case "R":
          if (!actionable || pendingIds.has(suggestion.id)) return;
          event.preventDefault();
          void review(suggestion.id, "rejected");
          return;
        case "u":
        case "U":
          if (!actionable || pendingIds.has(suggestion.id)) return;
          event.preventDefault();
          void review(suggestion.id, "pending");
          return;
        default:
      }
    },
    [disabled, focusRow, onShowSuggestion, pendingIds, review],
  );

  const sets = useMemo(
    () => (state.kind === "ready" ? state.sets : []),
    [state],
  );

  const renderSet = (set: RedactionSuggestionSet) => {
    const approved = set.suggestions.filter((s) => s.state === "approved");
    const rejected = set.suggestions.filter((s) => s.state === "rejected");
    const pending = set.suggestions.length - approved.length - rejected.length;
    const actionable = isActionableSet(set);
    const isApplying = applyingSetId === set.id;
    const titleId = `suggestion-set-${set.id}`;
    const sourceLabel = SOURCE_LABEL[set.source];

    return (
      <section
        key={set.id}
        aria-labelledby={titleId}
        className="space-y-3 rounded border border-border/65 bg-background/20 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 id={titleId} className="text-sm font-medium">
              {set.suggestions.length === 0
                ? `Nothing suggested, ${describeUncheckedCount(set.uncheckedPages.length)}`
                : set.suggestions.length === 1
                  ? "1 suggestion"
                  : `${set.suggestions.length} suggestions`}
            </h3>
            <p className="text-xs text-muted-foreground">
              {[sourceLabel, formatCreatedAt(set.createdAt)]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          {set.appliedAt ? (
            <Badge variant="secondary">Applied</Badge>
          ) : set.outOfDate ? (
            <Badge variant="outline" className="border-destructive/60">
              Out of date
            </Badge>
          ) : set.applying ? (
            <Badge variant="outline">Applying…</Badge>
          ) : null}
        </div>

        {set.outOfDate && !set.appliedAt ? (
          <p className="text-xs text-muted-foreground" role="note">
            The document changed after these suggestions were made. They are not
            shown on the pages and cannot be applied.
          </p>
        ) : null}

        <UncheckedPagesNote set={set} />

        {set.suggestions.length > 0 ? (
          <ul
            aria-label="Suggested regions"
            className="max-h-[320px] space-y-2 overflow-y-auto pr-1"
          >
            {set.suggestions.map((suggestion, index) => {
              const isPending = pendingIds.has(suggestion.id);
              const isFocused = focusedSuggestionId === suggestion.id;
              const canReview = actionable && !disabled && !isPending;
              return (
                <li
                  key={suggestion.id}
                  ref={(element) => {
                    if (element) rowRefs.current.set(suggestion.id, element);
                    else rowRefs.current.delete(suggestion.id);
                  }}
                  tabIndex={0}
                  data-testid="redaction-suggestion"
                  data-state={suggestion.state}
                  aria-label={`${suggestion.label}, page ${suggestion.pageIndex + 1}, ${STATE_LABEL[suggestion.state]}`}
                  onKeyDown={(event) => handleRowKeyDown(event, set, index)}
                  className={cn(
                    "space-y-2 rounded border border-border/60 p-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isFocused && "border-primary/70 bg-primary/5",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {suggestion.label}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Page {suggestion.pageIndex + 1}
                      </p>
                    </div>
                    <Badge
                      variant={
                        suggestion.state === "approved" ? "default" : "outline"
                      }
                      className={cn(
                        "shrink-0",
                        suggestion.state === "rejected" &&
                          "text-muted-foreground",
                      )}
                    >
                      {STATE_LABEL[suggestion.state]}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2"
                      disabled={set.outOfDate}
                      onClick={() => onShowSuggestion(suggestion)}
                      aria-label={`Show "${suggestion.label}" on page ${suggestion.pageIndex + 1}`}
                    >
                      <Eye className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                      Show
                    </Button>
                    {suggestion.state !== "approved" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2"
                        disabled={!canReview}
                        onClick={() => void review(suggestion.id, "approved")}
                        aria-label={`Approve "${suggestion.label}"`}
                      >
                        <Check
                          className="mr-1 h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        Approve
                      </Button>
                    ) : null}
                    {suggestion.state !== "rejected" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2"
                        disabled={!canReview}
                        onClick={() => void review(suggestion.id, "rejected")}
                        aria-label={`Reject "${suggestion.label}"`}
                      >
                        <X className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                        Reject
                      </Button>
                    ) : null}
                    {suggestion.state !== "pending" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2"
                        disabled={!canReview}
                        onClick={() => void review(suggestion.id, "pending")}
                        aria-label={`Undo the review of "${suggestion.label}"`}
                      >
                        <ArrowCounterClockwise
                          className="mr-1 h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        Undo
                      </Button>
                    ) : null}
                    {isPending ? (
                      <CircleNotch
                        className="h-4 w-4 animate-spin self-center text-muted-foreground"
                        aria-label="Saving"
                      />
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {set.suggestions.length > 0 ? (
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {approved.length} approved · {rejected.length} rejected · {pending}{" "}
            pending
          </p>
        ) : null}

        {actionable && set.suggestions.length > 0 ? (
          <Button
            ref={(element) => {
              if (element) applyButtonRefs.current.set(set.id, element);
              else applyButtonRefs.current.delete(set.id);
            }}
            type="button"
            className="w-full"
            disabled={disabled || approved.length === 0 || isApplying}
            onClick={() => {
              askedSetIdRef.current = set.id;
              setConfirmSet(set);
            }}
          >
            {isApplying ? (
              <>
                <CircleNotch
                  className="mr-2 h-4 w-4 animate-spin"
                  aria-hidden="true"
                />
                Applying…
              </>
            ) : (
              <>
                <ShieldCheck className="mr-2 h-4 w-4" aria-hidden="true" />
                {approved.length === 1
                  ? "Apply 1 approved suggestion"
                  : `Apply ${approved.length} approved suggestions`}
              </>
            )}
          </Button>
        ) : null}
      </section>
    );
  };

  return (
    <Card
      ref={cardRef}
      id={PANEL_ID}
      className="scroll-mt-40 border-border/70 bg-card/50 lg:shrink-0"
    >
      <CardHeader className="space-y-2 border-b border-border/60">
        <CardTitle className="text-base font-medium">
          Suggested redactions
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {state.kind === "loading" ? (
          <div className="space-y-2" aria-busy="true" aria-live="polite">
            <span className="sr-only">Loading suggestions…</span>
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : state.kind === "error" ? (
          <InlineError
            title="Suggestions unavailable"
            description={state.message}
            onRetry={() => void reload()}
          />
        ) : sets.length === 0 ? (
          <EmptyState
            variant="bare"
            compact
            icon={
              <ListChecks
                className="h-6 w-6 text-muted-foreground"
                aria-hidden
              />
            }
            title="No suggestions"
            description="Suggested regions appear here when they are made for this document. No suggestions does not mean that nothing sensitive is in it."
          />
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Review each region, then apply the approved ones. Rejected and
              pending regions are left as they are. Suggestions can miss
              something, so read the document as well. Keys: ↑ ↓ to move, Enter
              to show, A approve, R reject, U undo.
            </p>
            {applyError ? (
              <p role="alert" className="text-sm text-destructive">
                {applyError}
              </p>
            ) : null}
            {sets.map(renderSet)}
          </>
        )}
      </CardContent>

      <AlertDialog
        open={confirmSet !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmSet(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocusToApply}>
          <AlertDialogHeader>
            <AlertDialogTitle>Apply approved suggestions?</AlertDialogTitle>
            <AlertDialogDescription>
              {describeSuggestionsApply(keepsPreviousVersion)}
              {confirmSet && confirmSet.uncheckedPages.length > 0
                ? ` ${describeUncheckedCount(confirmSet.uncheckedPages.length)} and may still hold sensitive content.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const set = confirmSet;
                setConfirmSet(null);
                if (set) void runApply(set, {});
              }}
            >
              Apply and replace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={isQuestionOpen} onOpenChange={setIsQuestionOpen}>
        <AlertDialogContent onCloseAutoFocus={returnFocusToApply}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {question?.kind === "pictures"
                ? "Remove whole pictures?"
                : "Review redaction result"}
            </AlertDialogTitle>
            <AlertDialogDescription className="max-h-[50dvh] overflow-y-auto break-words">
              {question?.areasChanged
                ? "The approved areas changed while you were asked. "
                : null}
              {question?.kind === "pictures"
                ? describePictureRemoval(question.pages)
                : (question?.message ??
                  "The engine may have removed more than the approved regions.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setIsQuestionOpen(false);
                if (!question) return;
                const { areas, consent } = question;
                void runApply(question.set, {
                  ...consent,
                  ...(question.kind === "pictures"
                    ? { picturesConfirmed: { areas, pages: question.pages } }
                    : {
                        warningsAccepted: {
                          areas,
                          warnings: question.warnings,
                        },
                      }),
                });
              }}
            >
              {question?.kind === "pictures"
                ? "Remove pictures and replace"
                : "Save anyway"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
};
