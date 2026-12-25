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

// Review of redaction suggestions beside the redaction studio (Pre-AI item
// 21). Each suggestion is a region on one page; the studio draws them on the
// document, and this panel lists them so a person can show each on its page
// and approve or reject them one by one. Only approved regions are applied,
// on the server, through the same redaction engine as the studio, and the
// server refuses to save a result in which text is still readable inside an
// approved region. A set made for an earlier version of the document is
// shown as out of date and cannot be reviewed or applied.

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

type ApiError = { error?: string; code?: string };

const SUGGESTIONS_PATH = "/api/documents/redaction/suggestions";

const readError = async (response: Response, fallback: string) => {
  const payload = (await response.json().catch(() => null)) as ApiError | null;
  return {
    message: payload?.error || fallback,
    code: payload?.code ?? null,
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

type ApplyOutcome =
  | { kind: "applied" }
  | { kind: "warning"; message: string }
  | { kind: "failed" };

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
  const [warningSet, setWarningSet] = useState<{
    set: RedactionSuggestionSet;
    message: string;
  } | null>(null);
  const [applyingSetId, setApplyingSetId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  const apply = useCallback(
    async (
      set: RedactionSuggestionSet,
      acceptWarnings: boolean,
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
            acceptWarnings,
          }),
        });
        if (!response.ok) {
          const failure = await readError(
            response,
            "The suggestions could not be applied. Nothing was saved.",
          );
          if (failure.code === "REDACTION_WARNING") {
            return { kind: "warning", message: failure.message };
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
          "The suggestions could not be applied. Check your connection; nothing was saved.";
        setApplyError(message);
        showError(message);
        return { kind: "failed" };
      } finally {
        setApplyingSetId(null);
      }
    },
    [onApplied, reload, workspaceId],
  );

  const runApply = useCallback(
    async (set: RedactionSuggestionSet, acceptWarnings: boolean) => {
      const outcome = await apply(set, acceptWarnings);
      if (outcome.kind === "warning") {
        setWarningSet({ set, message: outcome.message });
      }
    },
    [apply],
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

    return (
      <section
        key={set.id}
        aria-labelledby={titleId}
        className="space-y-3 rounded border border-border/65 bg-background/20 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 id={titleId} className="text-sm font-medium">
              {set.suggestions.length === 1
                ? "1 suggestion"
                : `${set.suggestions.length} suggestions`}
            </h3>
            <p className="text-xs text-muted-foreground">
              {formatCreatedAt(set.createdAt)}
              {set.source === "synthetic" ? " · Test suggestions" : ""}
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
                      <Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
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

        <p className="text-xs text-muted-foreground" aria-live="polite">
          {approved.length} approved · {rejected.length} rejected · {pending}{" "}
          pending
        </p>

        {actionable ? (
          <Button
            type="button"
            className="w-full"
            disabled={disabled || approved.length === 0 || isApplying}
            onClick={() => setConfirmSet(set)}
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
    <Card className="border-border/70 bg-card/50 lg:shrink-0">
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
            description="Suggested regions appear here when they are made for this document."
          />
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Review each region, then apply the approved ones. Rejected and
              pending regions are left as they are. Keys: ↑ ↓ to move, Enter to
              show, A approve, R reject, U undo.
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
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Apply approved suggestions?</AlertDialogTitle>
            <AlertDialogDescription>
              {describeSuggestionsApply(keepsPreviousVersion)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const set = confirmSet;
                setConfirmSet(null);
                if (set) void runApply(set, false);
              }}
            >
              Apply and replace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={warningSet !== null}
        onOpenChange={(open) => {
          if (!open) setWarningSet(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Review redaction result</AlertDialogTitle>
            <AlertDialogDescription>
              {warningSet?.message ??
                "The engine may have removed more than the approved regions."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pendingWarning = warningSet;
                setWarningSet(null);
                if (pendingWarning) void runApply(pendingWarning.set, true);
              }}
            >
              Save anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
};
