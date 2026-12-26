/**
 * `?page=7` on a document's screen opens the document at that page. Pages
 * count from 1, as people count them. Shared links do not read it.
 */
export const DOCUMENT_PAGE_PARAM = "page";

/** The page an address asks for, or null when it names no usable page. */
export const readDocumentPageParam = (
  params: Pick<URLSearchParams, "get">,
): number | null => {
  const raw = params.get(DOCUMENT_PAGE_PARAM)?.trim() ?? "";
  return /^[1-9]\d{0,6}$/.test(raw) ? Number(raw) : null;
};
