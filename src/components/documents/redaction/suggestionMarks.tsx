"use client";

import React, { useCallback, useRef, useState } from "react";

import {
  getAreaCssProperties,
  type PageOverlayContext,
} from "@/components/documents/pdf/geometry/pageAreas";
import type { RedactionSuggestion } from "@/components/documents/redaction/useRedactionSuggestions";
import { cn } from "@/lib/utils";

/**
 * The suggestions marked on the pages of a viewer, and the way from the list
 * to a mark. Put `viewerContainerRef` around the viewer and `renderMarks` into
 * one of its overlays. Give it only suggestions for the file the viewer shows:
 * the regions of another version belong to another file.
 */
export const useSuggestionMarks = (
  suggestions: readonly RedactionSuggestion[],
) => {
  const [focusedSuggestionId, setFocusedSuggestionId] = useState<string | null>(
    null,
  );
  const viewerContainerRef = useRef<HTMLDivElement>(null);

  const showSuggestion = useCallback((suggestion: RedactionSuggestion) => {
    setFocusedSuggestionId(suggestion.id);
    const container = viewerContainerRef.current;
    if (!container) return;
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reduceMotion ? "auto" : "smooth";
    const page = container.querySelector<HTMLElement>(
      `[data-page-number="${suggestion.pageIndex + 1}"]`,
    );
    page?.scrollIntoView({ block: "center", behavior });
    // Once the page has drawn its overlay, centre the region itself.
    window.setTimeout(() => {
      container
        .querySelector<HTMLElement>(`[data-suggestion-id="${suggestion.id}"]`)
        ?.scrollIntoView({ block: "center", behavior });
    }, 400);
  }, []);

  const renderMarks = useCallback(
    ({
      pageIndex,
      rotation,
    }: Pick<PageOverlayContext, "pageIndex" | "rotation">): React.ReactNode =>
      suggestions
        .filter((suggestion) => suggestion.pageIndex === pageIndex)
        .map((suggestion) => {
          const focused = suggestion.id === focusedSuggestionId;
          return (
            <div
              key={`suggestion-${suggestion.id}`}
              data-suggestion-id={suggestion.id}
              data-suggestion-state={suggestion.state}
              aria-hidden="true"
              style={getAreaCssProperties(
                { pageIndex, ...suggestion.region },
                rotation,
              )}
              className={cn(
                // The line stands outside the region: small words stay readable.
                "pointer-events-none absolute z-[15] rounded-[1px] outline-offset-1",
                suggestion.state === "pending" &&
                  "bg-sky-400/25 outline-1 outline-sky-600",
                suggestion.state === "approved" &&
                  "bg-red-500/30 outline-2 outline-red-600",
                suggestion.state === "rejected" &&
                  "bg-transparent outline-1 outline-muted-foreground/50 outline-dashed",
                focused &&
                  "ring-2 ring-primary ring-offset-1 ring-offset-background",
              )}
            >
              {focused ? (
                <span className="absolute -top-6 left-0 max-w-[16rem] truncate rounded bg-primary px-1.5 py-0.5 text-[11px] font-medium text-primary-foreground">
                  {suggestion.label}
                </span>
              ) : null}
            </div>
          );
        }),
    [focusedSuggestionId, suggestions],
  );

  return {
    focusedSuggestionId,
    showSuggestion,
    renderMarks,
    viewerContainerRef,
  };
};
