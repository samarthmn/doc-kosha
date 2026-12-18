import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { IncompleteListError } from "@/lib/pagedQuery";

// Review round 1 (F6): the owner list's link counts. One request for every
// file in a big folder made the URL too long or was cut at 1,000 link rows,
// and the counts showed empty or low with no error.

const counts = import("@/components/documents/documentLinkCounts");

const documentId = (index: number): string =>
  `60000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

type LinkRow = { document_id: string | null };
type PageCall = { ids: string[]; from: number; to: number };

/** Links on the files, served like PostgREST: at most 1,000 rows a page. */
const linksTable = (
  linksPerDocument: (id: string) => number,
  options: { failChunk?: number } = {},
) => {
  const calls: PageCall[] = [];
  const chunks: string[][] = [];
  const fetchPage = async (ids: string[], from: number, to: number) => {
    calls.push({ ids, from, to });
    if (from === 0) chunks.push(ids);
    if (
      options.failChunk !== undefined &&
      chunks.length - 1 === options.failChunk
    ) {
      return { data: null, error: { message: "chunk down" } };
    }
    const rows: LinkRow[] = ids.flatMap((id) =>
      Array.from({ length: linksPerDocument(id) }, () => ({ document_id: id })),
    );
    const end = Math.min(to, from + 999);
    return { data: rows.slice(from, end + 1), error: null };
  };
  return { fetchPage, calls, chunks };
};

test("link counts read the folder's files in chunks small enough for a request URL", async () => {
  const { loadDocumentLinkCounts, LINK_COUNT_IDS_PER_REQUEST } = await counts;
  const ids = Array.from({ length: 250 }, (_, index) => documentId(index + 1));
  const table = linksTable((id) => (id.endsWith("7") ? 2 : 1));

  const result = await loadDocumentLinkCounts(
    [...ids, ids[0]!, ids[1]!],
    table.fetchPage,
  );

  assert.equal(LINK_COUNT_IDS_PER_REQUEST, 100);
  assert.deepEqual(
    table.chunks.map((chunk) => chunk.length),
    [100, 100, 50],
  );
  assert.deepEqual(table.chunks.flat(), ids, "each file is asked for once");
  for (const chunk of table.chunks) {
    // The filter the client sends: document_id=in.(id,id,...).
    const filter = `document_id=in.(${chunk.join(",")})`;
    assert.ok(filter.length < 4_000, `${filter.length} characters`);
  }
  assert.equal(Object.keys(result).length, 250);
  assert.equal(result[documentId(7)], 2);
  assert.equal(result[documentId(8)], 1);
  assert.equal(result[documentId(250)], 1);
});

test("each chunk is read a page at a time, so a chunk with over 1,000 links counts them all", async () => {
  const { loadDocumentLinkCounts } = await counts;
  const ids = [documentId(1), documentId(2)];
  const table = linksTable((id) => (id === documentId(1) ? 1_200 : 300));

  const result = await loadDocumentLinkCounts(ids, table.fetchPage);

  assert.deepEqual(result, { [documentId(1)]: 1_200, [documentId(2)]: 300 });
  assert.deepEqual(
    table.calls.map(({ from, to }) => [from, to]),
    [
      [0, 999],
      [1_000, 1_999],
      [1_500, 2_499],
    ],
    "pages continue after the rows received and end on an empty page",
  );
});

test("a chunk that fails fails the whole count, so no low counts are shown", async () => {
  const { loadDocumentLinkCounts } = await counts;
  const ids = Array.from({ length: 250 }, (_, index) => documentId(index + 1));
  const table = linksTable(() => 1, { failChunk: 1 });

  await assert.rejects(
    loadDocumentLinkCounts(ids, table.fetchPage),
    (error: unknown) =>
      error instanceof IncompleteListError && error.reason === "page_error",
  );
});

test("no files asks for nothing", async () => {
  const { loadDocumentLinkCounts } = await counts;
  const table = linksTable(() => 1);

  assert.deepEqual(await loadDocumentLinkCounts([], table.fetchPage), {});
  assert.equal(table.calls.length, 0);
});

test("the owner list counts links with the chunked loader and shows an error state when it fails", async () => {
  const source = await readFile(
    new URL("../../src/components/pages/DocumentsClient.tsx", import.meta.url),
    "utf8",
  );
  const effect = source.slice(
    source.indexOf("loadDocumentLinkCounts("),
    source.indexOf("}, [rows, supabase, enableRowLinks"),
  );
  assert.ok(effect.length > 0, "the link counts come from the chunked loader");
  assert.match(
    effect,
    /\.from\("links"\)\s*\.select\("document_id"\)\s*\.in\("document_id", chunk\)\s*\.order\("id", \{ ascending: true \}\)\s*\.range\(from, to\)/,
  );
  assert.doesNotMatch(source, /\.in\("document_id", ids\)/);
  assert.match(
    effect,
    /catch[\s\S]*?setDocIdToLinkCount\(\{\}\);\s*setLinkCountsFailed\(true\);/,
  );

  // The error state replaces the counts; it offers a retry.
  assert.match(
    source,
    /enableRowLinks && linkCountsFailed && !listLoadFailed \? \(\s*<LinkCountsLoadError\s+onRetry=/,
  );
  const rowCounts = source.match(/enableRowLinks && !linkCountsFailed/g) ?? [];
  assert.equal(rowCounts.length, 2, "both row layouts hide counts on failure");
  assert.doesNotMatch(source, /\{enableRowLinks\s*\?\s*\(\(\) => \{/);
});
