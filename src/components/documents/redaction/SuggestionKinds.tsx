"use client";

import React from "react";
import { Check, X } from "@phosphor-icons/react";

import {
  groupByKind,
  isActionableSet,
  type RedactionSuggestion,
  type RedactionSuggestionsController,
  type RedactionSuggestionSet,
  type SuggestionState,
} from "@/components/documents/redaction/useRedactionSuggestions";
import { useSuggestionKeys } from "@/components/documents/redaction/useSuggestionKeys";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type ReviewButtonsProps = {
  /** What the buttons are about, for a screen reader. */
  about: string;
  /** The state all of them have now; null when they differ. */
  state: SuggestionState | null;
  /** Shown on the buttons after "Approve" and "Reject". */
  suffix?: string;
  /** Another change is being saved. */
  isBusy: boolean;
  onReview: (next: SuggestionState) => void;
};

/**
 * Approve and Reject. The active one is pressed; pressing it again takes the
 * decision back. They stay focusable while a change is saved, so that the
 * keyboard does not lose its place.
 */
const ReviewButtons: React.FC<ReviewButtonsProps> = ({
  about,
  state,
  suffix = "",
  isBusy,
  onReview,
}) => {
  const button = (
    target: "approved" | "rejected",
    verb: string,
    Icon: typeof Check,
  ) => {
    const isActive = state === target;
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-pressed={isActive}
        aria-disabled={isBusy}
        aria-label={`${verb}${suffix} ${about}`}
        className={cn(
          "h-9 rounded-full px-3 text-xs lg:h-7 lg:px-2.5",
          "aria-disabled:cursor-default! aria-disabled:opacity-[var(--dk-disabled-opacity)]",
          isActive &&
            (target === "approved"
              ? "border-primary bg-primary/15 text-primary hover:bg-primary/20"
              : "border-foreground/40 bg-muted text-foreground"),
        )}
        onClick={() => {
          if (!isBusy) onReview(isActive ? "pending" : target);
        }}
      >
        <Icon
          className="size-3.5"
          weight={isActive ? "bold" : "regular"}
          aria-hidden="true"
        />
        {verb}
        {suffix}
      </Button>
    );
  };
  return (
    <div className="flex shrink-0 gap-1.5">
      {button("approved", "Approve", Check)}
      {button("rejected", "Reject", X)}
    </div>
  );
};

type SuggestionKindsProps = {
  set: RedactionSuggestionSet;
  controller: RedactionSuggestionsController;
  focusedSuggestionId: string | null;
  /** False when the shown file is not the one the suggestions are for. */
  canShow: boolean;
  /** The approved ones are being applied. */
  disabled: boolean;
  onShowSuggestion: (suggestion: RedactionSuggestion) => void;
};

/**
 * The suggestions of one set by kind, each to approve or reject, and all of
 * one kind at once. Without the buttons for a set that cannot be reviewed.
 */
export const SuggestionKinds: React.FC<SuggestionKindsProps> = ({
  set,
  controller,
  focusedSuggestionId,
  canShow,
  disabled,
  onShowSuggestion,
}) => {
  const { review, reviewKind, pendingIds } = controller;
  const { setRow, onRowKeyDown } = useSuggestionKeys();
  const kinds = groupByKind(set.suggestions);
  const inScreenOrder = kinds.flatMap(({ suggestions }) => suggestions);
  const isReviewable = isActionableSet(set);

  return (
    <div className="space-y-4">
      {kinds.map(({ label, suggestions }, kindIndex) => {
        const titleId = `suggestion-kind-${set.id}-${kindIndex}`;
        const [{ state: firstState }] = suggestions;
        const commonState = suggestions.every(
          ({ state }) => state === firstState,
        )
          ? firstState
          : null;
        return (
          <section key={label} aria-labelledby={titleId} className="space-y-2">
            {/* One of a kind says it all in its own row. */}
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-2",
                suggestions.length === 1 && "sr-only",
              )}
            >
              <h3 id={titleId} className="min-w-0 text-sm font-medium">
                {label}{" "}
                <span className="text-muted-foreground">
                  {suggestions.length}
                </span>
              </h3>
              {isReviewable && suggestions.length > 1 ? (
                <ReviewButtons
                  about={`${suggestions.length} of the kind "${label}"`}
                  suffix=" all"
                  state={commonState}
                  isBusy={
                    disabled || suggestions.some(({ id }) => pendingIds.has(id))
                  }
                  onReview={(next) => void reviewKind(set, label, next)}
                />
              ) : null}
            </div>
            <ul className="space-y-2">
              {suggestions.map((suggestion) => {
                const page = `Page ${suggestion.pageIndex + 1}`;
                const isBusy = disabled || pendingIds.has(suggestion.id);
                return (
                  <li
                    key={suggestion.id}
                    data-testid="redaction-suggestion"
                    data-state={suggestion.state}
                    className={cn(
                      "flex items-center gap-2 rounded border border-border/60 bg-background/20 p-2",
                      focusedSuggestionId === suggestion.id &&
                        "border-primary/70 bg-primary/5",
                      suggestion.state === "rejected" && "border-dashed",
                    )}
                  >
                    <button
                      type="button"
                      ref={(element) => setRow(suggestion.id, element)}
                      aria-disabled={!canShow}
                      aria-label={`${label}, ${page}, ${suggestion.state}. Show on the page`}
                      className="min-w-0 flex-1 cursor-pointer rounded px-1 py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid aria-disabled:cursor-default"
                      onClick={() => {
                        if (canShow) onShowSuggestion(suggestion);
                      }}
                      onKeyDown={(event) =>
                        onRowKeyDown(event, {
                          suggestions: inScreenOrder,
                          suggestion,
                          canReview: isReviewable && !isBusy,
                          canShow,
                          onReview: (next) => void review(suggestion.id, next),
                          onShow: onShowSuggestion,
                        })
                      }
                    >
                      <span className="block text-sm font-medium break-words">
                        {label}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {suggestion.state === "pending"
                          ? page
                          : `${page} · ${suggestion.state}`}
                      </span>
                    </button>
                    {isReviewable ? (
                      <ReviewButtons
                        about={`"${label}" on page ${suggestion.pageIndex + 1}`}
                        state={suggestion.state}
                        isBusy={isBusy}
                        onReview={(next) => void review(suggestion.id, next)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
};
