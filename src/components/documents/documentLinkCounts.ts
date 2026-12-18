import { fetchAllRows } from "@/lib/pagedQuery";

/**
 * File ids per links request. A uuid takes 37 characters in the request's
 * `document_id=in.(...)` filter, so 100 of them keep the URL under 4 KB,
 * well within what browsers, proxies and the API accept.
 */
export const LINK_COUNT_IDS_PER_REQUEST = 100;

type LinkRow = { document_id: string | null };

/**
 * The number of links on each of the given files. The ids are asked for a
 * chunk at a time and each chunk is read a page at a time (the query must
 * be ordered by `id`), so neither the URL length nor the API's 1,000-row
 * cap can cut the counts short. Throws `IncompleteListError` when any chunk
 * fails, so a caller shows an error rather than low counts.
 */
export const loadDocumentLinkCounts = async (
  documentIds: readonly string[],
  fetchPage: (
    ids: string[],
    from: number,
    to: number,
  ) => PromiseLike<{ data: LinkRow[] | null; error: unknown }>,
  options: { signal?: AbortSignal } = {},
): Promise<Record<string, number>> => {
  const ids = Array.from(new Set(documentIds));
  const counts: Record<string, number> = {};
  for (let start = 0; start < ids.length; start += LINK_COUNT_IDS_PER_REQUEST) {
    const chunk = ids.slice(start, start + LINK_COUNT_IDS_PER_REQUEST);
    const rows = await fetchAllRows<LinkRow>(
      (from, to) => fetchPage(chunk, from, to),
      { signal: options.signal },
    );
    for (const row of rows) {
      if (row.document_id) {
        counts[row.document_id] = (counts[row.document_id] ?? 0) + 1;
      }
    }
  }
  return counts;
};
