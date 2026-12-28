/**
 * Zero-based page indexes as people read them: "page 3", "pages 2, 4–9".
 * An empty list gives an empty string.
 */
export const formatPageList = (pageIndexes: readonly number[]): string => {
  const pages = [...new Set(pageIndexes)].sort((a, b) => a - b);
  if (pages.length === 0) return "";

  const ranges: string[] = [];
  let first = pages[0];
  let last = pages[0];
  const closeRange = () =>
    ranges.push(first === last ? `${first + 1}` : `${first + 1}–${last + 1}`);
  for (const page of pages.slice(1)) {
    if (page !== last + 1) {
      closeRange();
      first = page;
    }
    last = page;
  }
  closeRange();
  return `${pages.length === 1 ? "page" : "pages"} ${ranges.join(", ")}`;
};
