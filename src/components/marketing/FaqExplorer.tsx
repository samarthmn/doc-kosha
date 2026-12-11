"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import FaqCopyLinkButton from "@/components/marketing/FaqCopyLinkButton";
import FaqSections, {
  type FaqSection,
} from "@/components/marketing/FaqSections";
import { Input } from "@/components/ui/input";
import {
  FAQ_SEARCH_MAX_LENGTH,
  createFaqItemIds,
  faqItemMatches,
  parseFaqQuery,
} from "@/modules/faq/faqSearch";

type FaqExplorerProps = {
  sections: FaqSection[];
};

const FaqExplorer: React.FC<FaqExplorerProps> = ({ sections }) => {
  const [query, setQuery] = useState("");
  const [hasTyped, setHasTyped] = useState(false);

  const sectionsWithIds = useMemo(() => {
    const ids = createFaqItemIds(
      sections.flatMap((section) => section.items.map((item) => item.q)),
    );
    let index = 0;
    return sections.map((section) => ({
      ...section,
      items: section.items.map((item) => ({ ...item, id: ids[index++] })),
    }));
  }, [sections]);

  const knownIds = useMemo(
    () =>
      new Set(
        sectionsWithIds.flatMap((section) => section.items.map((i) => i.id)),
      ),
    [sectionsWithIds],
  );

  const goToHash = useCallback(
    (clearSearch: boolean) => {
      let id: string;
      try {
        id = decodeURIComponent(window.location.hash.slice(1));
      } catch {
        return;
      }
      if (!knownIds.has(id)) return;
      // The row may be hidden by a search; clear it and render before
      // scrolling. Only the hashchange event handler may flush: on load the
      // search is still empty, and flushSync must not run inside an effect.
      if (clearSearch) flushSync(() => setQuery(""));
      const row = document.getElementById(id);
      if (!(row instanceof HTMLDetailsElement)) return;
      row.open = true;
      row.scrollIntoView({ block: "start", behavior: "instant" });
    },
    [knownIds],
  );

  useEffect(() => {
    const onHashChange = () => goToHash(true);
    goToHash(false);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [goToHash]);

  const words = parseFaqQuery(query);
  const hiddenItemIds = new Set<string>();
  let total = 0;
  for (const section of sectionsWithIds) {
    for (const item of section.items) {
      total += 1;
      if (!faqItemMatches(item, words)) hiddenItemIds.add(item.id);
    }
  }
  const matchCount = total - hiddenItemIds.size;

  let status = "";
  if (hasTyped) {
    if (words.length === 0) status = `Showing all ${total} questions.`;
    else if (matchCount === 0) status = "No questions match.";
    else if (matchCount === 1) status = "1 question matches.";
    else status = `${matchCount} questions match.`;
  }

  return (
    <>
      <div className="mx-auto mb-10 max-w-3xl px-4" data-faq-js-only>
        <label
          className="mb-2 block text-base font-medium"
          htmlFor="faq-search"
        >
          What would you like to know?
        </label>
        <Input
          autoComplete="off"
          className="h-11 text-base"
          id="faq-search"
          maxLength={FAQ_SEARCH_MAX_LENGTH}
          onChange={(event) => {
            setQuery(event.target.value.slice(0, FAQ_SEARCH_MAX_LENGTH));
            setHasTyped(true);
          }}
          placeholder="Try “trial” or “watermark”"
          type="search"
          value={query}
        />
        <p aria-live="polite" className="sr-only" role="status">
          {status}
        </p>
        {words.length > 0 && matchCount === 0 ? (
          <p className="mt-4 text-base leading-7 text-muted-foreground">
            We couldn&apos;t find an answer for “{query.trim()}”. Try different
            words, or{" "}
            <Link
              className="text-primary underline underline-offset-4"
              href="/contact"
            >
              ask us directly
            </Link>
            .
          </p>
        ) : null}
      </div>
      <FaqSections
        hiddenItemIds={hiddenItemIds}
        renderItemAction={(item) => (
          <FaqCopyLinkButton id={item.id} question={item.q} />
        )}
        sections={sectionsWithIds}
      />
    </>
  );
};

export default FaqExplorer;
