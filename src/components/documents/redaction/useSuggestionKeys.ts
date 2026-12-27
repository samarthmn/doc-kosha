"use client";

import React, { useCallback, useRef } from "react";

import type {
  RedactionSuggestion,
  SuggestionState,
} from "@/components/documents/redaction/useRedactionSuggestions";

type SuggestionRow = {
  /** All rows of the list, in the order of the screen. */
  suggestions: readonly RedactionSuggestion[];
  /** The suggestion of this row. */
  suggestion: RedactionSuggestion;
  canReview: boolean;
  canShow: boolean;
  onReview: (next: SuggestionState) => void;
  onShow: (suggestion: RedactionSuggestion) => void;
};

/**
 * The keys of a list of suggestions: arrows, Home and End to move, Enter to
 * show, A to approve, R to reject, U to undo.
 */
export const useSuggestionKeys = () => {
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());

  /** The ref of the element of a row that takes the keys. */
  const setRow = useCallback((id: string, element: HTMLElement | null) => {
    if (element) rowRefs.current.set(id, element);
    else rowRefs.current.delete(id);
  }, []);

  const onRowKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>, row: SuggestionRow) => {
      if (event.target !== event.currentTarget) return;
      // Ctrl+A and Ctrl+R belong to the browser.
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const { suggestions, suggestion } = row;
      const index = suggestions.findIndex(({ id }) => id === suggestion.id);
      const focusRow = (next: RedactionSuggestion | undefined) => {
        event.preventDefault();
        if (next) rowRefs.current.get(next.id)?.focus();
      };
      const review = (next: SuggestionState) => {
        if (!row.canReview) return;
        event.preventDefault();
        row.onReview(next);
      };
      switch (event.key) {
        case "ArrowDown":
          focusRow(suggestions[index + 1]);
          return;
        case "ArrowUp":
          focusRow(suggestions[index - 1]);
          return;
        case "Home":
          focusRow(suggestions[0]);
          return;
        case "End":
          focusRow(suggestions[suggestions.length - 1]);
          return;
        case "Enter":
        case " ":
          event.preventDefault();
          if (row.canShow) row.onShow(suggestion);
          return;
        case "a":
        case "A":
          review("approved");
          return;
        case "r":
        case "R":
          review("rejected");
          return;
        case "u":
        case "U":
          review("pending");
          return;
        default:
      }
    },
    [],
  );

  return { setRow, onRowKeyDown };
};
