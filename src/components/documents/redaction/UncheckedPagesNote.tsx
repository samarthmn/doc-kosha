"use client";

import React from "react";
import { WarningCircle } from "@phosphor-icons/react";

import type { RedactionSuggestionSet } from "@/components/documents/redaction/useRedactionSuggestions";
import { cn } from "@/lib/utils";
import { formatPageList } from "@/modules/documents/pageList";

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

/**
 * Pages nothing was looked for on. It stands above the suggestions, so that
 * nobody takes those pages for clean.
 */
export const UncheckedPagesNote: React.FC<{ set: RedactionSuggestionSet }> = ({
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
