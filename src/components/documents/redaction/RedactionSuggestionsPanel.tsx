"use client";

import React, { useEffect, useMemo, useRef } from "react";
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
  ApplySuggestionsQuestions,
  useApplySuggestions,
} from "@/components/documents/redaction/applySuggestions";
import {
  describeUncheckedCount,
  UncheckedPagesNote,
} from "@/components/documents/redaction/UncheckedPagesNote";
import {
  isActionableSet,
  type RedactionSuggestion,
  type RedactionSuggestionsController,
  type RedactionSuggestionSet,
  type SuggestionState,
} from "@/components/documents/redaction/useRedactionSuggestions";
import { useSuggestionKeys } from "@/components/documents/redaction/useSuggestionKeys";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export { describeSuggestionsApply } from "@/components/documents/redaction/applySuggestions";

// Review of redaction suggestions beside the redaction studio (Pre-AI item
// 21). Each suggestion is a region on one page; the studio draws them on the
// document, and this panel lists them so a person can show each on its page
// and approve or reject them one by one. A set made for an earlier version of
// the document is shown as out of date and cannot be reviewed or applied.
// The review dialog of the document's page (`RedactionReviewDialog`) uses the
// same loading, marks, keys, note and questions.

/** A link to the redaction page can end in this and lead to the list. */
const PANEL_ID = "suggested-redactions";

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
  const { askToApply, applyingSetId, applyError, setApplyButton, questions } =
    useApplySuggestions({ workspaceId, reload, onApplied });
  const { setRow, onRowKeyDown } = useSuggestionKeys();
  const cardRef = useRef<HTMLDivElement>(null);

  // The browser looks for the target of the link while the page still loads,
  // and on a phone the list stands below the document.
  const isLoaded = state.kind !== "loading";
  useEffect(() => {
    if (isLoaded && window.location.hash === `#${PANEL_ID}`) {
      cardRef.current?.scrollIntoView();
    }
  }, [isLoaded]);

  const sets = useMemo(
    () => (state.kind === "ready" ? state.sets : []),
    [state],
  );

  const renderSet = (set: RedactionSuggestionSet) => {
    const approved = set.suggestions.filter((s) => s.state === "approved");
    const rejected = set.suggestions.filter((s) => s.state === "rejected");
    const pending = set.suggestions.length - approved.length - rejected.length;
    const actionable = isActionableSet(set);
    const isSavingReview = set.suggestions.some(({ id }) => pendingIds.has(id));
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
            {set.suggestions.map((suggestion) => {
              const isPending = pendingIds.has(suggestion.id);
              const isFocused = focusedSuggestionId === suggestion.id;
              const canReview = actionable && !disabled && !isPending;
              return (
                <li
                  key={suggestion.id}
                  ref={(element) => setRow(suggestion.id, element)}
                  tabIndex={0}
                  data-testid="redaction-suggestion"
                  data-state={suggestion.state}
                  aria-label={`${suggestion.label}, page ${suggestion.pageIndex + 1}, ${STATE_LABEL[suggestion.state]}`}
                  onKeyDown={(event) =>
                    onRowKeyDown(event, {
                      suggestions: set.suggestions,
                      suggestion,
                      canReview,
                      canShow: !set.outOfDate,
                      onReview: (next) => void review(suggestion.id, next),
                      onShow: onShowSuggestion,
                    })
                  }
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
            ref={(element) => setApplyButton(set.id, element)}
            type="button"
            className="w-full"
            disabled={
              disabled || approved.length === 0 || isApplying || isSavingReview
            }
            onClick={() => askToApply(set)}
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

      <ApplySuggestionsQuestions
        questions={questions}
        keepsPreviousVersion={keepsPreviousVersion}
      />
    </Card>
  );
};
