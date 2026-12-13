import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { FileListLoadError } from "@/components/documents/FileListLoadError";
import { PublicRoomListFailure } from "@/components/public/PublicRoomListFailure";
import {
  DEFAULT_LIST_MAX_ROWS,
  DEFAULT_LIST_PAGE_SIZE,
  IncompleteListError,
  LIST_INCOMPLETE_CODE,
  fetchAllRows,
  incompleteListFailure,
  loadWholeLists,
  type IncompleteListReason,
} from "@/lib/pagedQuery";
import { collectPaginatedAlcMetadata } from "@/modules/public-links";
import { PublicMessagesProvider } from "@/modules/public-links/PublicMessagesContext";
import { getPublicMessages } from "@/modules/public-links/i18n";
import { PUBLIC_LANGUAGE_VALUES } from "@/modules/public-links/types";

// DK-14: a list loads in full or fails. Review Focus 3: page 3 of 6 failing,
// or an abort midway, gives an error and a retry, never a partial list and
// never a partial ZIP.

type Row = { id: string };

const rowsOf = (count: number): Row[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `row-${String(index).padStart(5, "0")}`,
  }));

/**
 * A fake table that answers each requested range from `rows` and records
 * every request. `failOnCall` makes that request answer with an error, and
 * `cap` plays a server that returns fewer rows than asked for.
 */
const fakeTable = (
  rows: readonly Row[],
  options: { failOnCall?: number; cap?: number } = {},
) => {
  const calls: Array<[number, number]> = [];
  const failure = new Error(`page ${options.failOnCall ?? 0} failed`);
  const fetchPage = async (from: number, to: number) => {
    calls.push([from, to]);
    if (options.failOnCall === calls.length) {
      return { data: null, error: failure };
    }
    const end = Math.min(to + 1, from + (options.cap ?? Number.MAX_VALUE));
    return { data: rows.slice(from, end), error: null };
  };
  return { calls, failure, fetchPage };
};

const isIncomplete =
  (reason: IncompleteListReason) =>
  (error: unknown): boolean =>
    error instanceof IncompleteListError && error.reason === reason;

test("2,345 rows in pages of 1,000 come back complete and in order after an empty fourth page", async () => {
  const rows = rowsOf(2_345);
  const table = fakeTable(rows);

  const result = await fetchAllRows(table.fetchPage);

  assert.deepEqual(table.calls, [
    [0, 999],
    [1_000, 1_999],
    [2_000, 2_999],
    [2_345, 3_344],
  ]);
  assert.deepEqual(result, rows);
});

test("exactly 1,000 rows fetch the empty page and return 1,000", async () => {
  const rows = rowsOf(1_000);
  const table = fakeTable(rows);

  const result = await fetchAllRows(table.fetchPage);

  assert.deepEqual(table.calls, [
    [0, 999],
    [1_000, 1_999],
  ]);
  assert.equal(result.length, 1_000);
  assert.deepEqual(result, rows);
});

test("an error on page 2 throws page_error and returns nothing", async () => {
  const table = fakeTable(rowsOf(2_345), { failOnCall: 2 });
  let returned: Row[] | undefined;

  await assert.rejects(
    fetchAllRows(table.fetchPage).then((rows) => {
      returned = rows;
    }),
    (error: unknown) =>
      isIncomplete("page_error")(error) &&
      (error as IncompleteListError).cause === table.failure,
  );

  assert.equal(returned, undefined);
  assert.deepEqual(table.calls, [
    [0, 999],
    [1_000, 1_999],
  ]);
});

test("page 3 of 6 failing stops the load with page_error and asks for no later page", async () => {
  const table = fakeTable(rowsOf(5_500), { failOnCall: 3 });

  await assert.rejects(
    fetchAllRows(table.fetchPage),
    isIncomplete("page_error"),
  );

  assert.deepEqual(table.calls, [
    [0, 999],
    [1_000, 1_999],
    [2_000, 2_999],
  ]);
});

test("a page request that rejects is a page_error", async () => {
  const rows = rowsOf(1_500);
  const network = new TypeError("fetch failed");
  let calls = 0;

  await assert.rejects(
    fetchAllRows(async (from, to) => {
      calls += 1;
      if (calls === 2) throw network;
      return { data: rows.slice(from, to + 1), error: null };
    }),
    (error: unknown) =>
      isIncomplete("page_error")(error) &&
      (error as IncompleteListError).cause === network,
  );
  assert.equal(calls, 2);
});

test("an abort midway throws aborted, even when the aborted request answers with an error", async () => {
  const rows = rowsOf(2_345);
  const controller = new AbortController();
  const calls: Array<[number, number]> = [];

  await assert.rejects(
    fetchAllRows(
      async (from, to) => {
        calls.push([from, to]);
        if (calls.length === 2) {
          // Supabase answers an aborted request with an error response.
          controller.abort();
          return { data: null, error: new Error("AbortError") };
        }
        return { data: rows.slice(from, to + 1), error: null };
      },
      { signal: controller.signal },
    ),
    isIncomplete("aborted"),
  );
  assert.equal(calls.length, 2);
});

test("an abort that lands while a page succeeds still throws aborted and asks for nothing more", async () => {
  const rows = rowsOf(2_345);
  const controller = new AbortController();
  let calls = 0;

  await assert.rejects(
    fetchAllRows(
      async (from, to) => {
        calls += 1;
        controller.abort();
        return { data: rows.slice(from, to + 1), error: null };
      },
      { signal: controller.signal },
    ),
    isIncomplete("aborted"),
  );
  assert.equal(calls, 1);
});

test("an already-aborted signal asks for no page", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;

  await assert.rejects(
    fetchAllRows(
      async () => {
        calls += 1;
        return { data: [], error: null };
      },
      { signal: controller.signal },
    ),
    isIncomplete("aborted"),
  );
  assert.equal(calls, 0);
});

test("20,001 rows throw too_many_rows; 20,000 rows load", async () => {
  assert.equal(DEFAULT_LIST_PAGE_SIZE, 1_000);
  assert.equal(DEFAULT_LIST_MAX_ROWS, 20_000);

  const over = fakeTable(rowsOf(20_001));
  await assert.rejects(
    fetchAllRows(over.fetchPage),
    isIncomplete("too_many_rows"),
  );
  assert.equal(over.calls.length, 21);

  const exact = fakeTable(rowsOf(20_000));
  const rows = await fetchAllRows(exact.fetchPage);
  assert.equal(rows.length, 20_000);
  assert.equal(exact.calls.length, 21);
  assert.deepEqual(exact.calls.at(-1), [20_000, 20_999]);
});

test("a server cap below the page size still loads every row in order", async () => {
  const rows = rowsOf(1_205);
  const table = fakeTable(rows, { cap: 400 });

  const result = await fetchAllRows(table.fetchPage);

  assert.deepEqual(table.calls, [
    [0, 999],
    [400, 1_399],
    [800, 1_799],
    [1_200, 2_199],
    [1_205, 2_204],
  ]);
  assert.deepEqual(result, rows);
});

test("a page with no data and no error is not taken as the end of the list", async () => {
  const rows = rowsOf(1_500);
  let calls = 0;

  await assert.rejects(
    fetchAllRows(async (from, to) => {
      calls += 1;
      return calls === 2
        ? { data: null, error: null }
        : { data: rows.slice(from, to + 1), error: null };
    }),
    isIncomplete("page_error"),
  );
});

test("page size and row limit can be set; bad values are programming errors", async () => {
  const five = fakeTable(rowsOf(5));
  assert.equal(
    (await fetchAllRows(five.fetchPage, { pageSize: 2, maxRows: 5 })).length,
    5,
  );
  assert.deepEqual(five.calls, [
    [0, 1],
    [2, 3],
    [4, 5],
    [5, 6],
  ]);

  const six = fakeTable(rowsOf(6));
  await assert.rejects(
    fetchAllRows(six.fetchPage, { pageSize: 2, maxRows: 5 }),
    isIncomplete("too_many_rows"),
  );

  for (const options of [
    { pageSize: 0 },
    { pageSize: 1.5 },
    { maxRows: 0 },
    { maxRows: Number.NaN },
  ]) {
    await assert.rejects(
      fetchAllRows(fakeTable([]).fetchPage, options),
      (error: unknown) =>
        error instanceof RangeError && !(error instanceof IncompleteListError),
    );
  }
});

test("IncompleteListError names its reason and keeps the cause", () => {
  const cause = new Error("timeout");
  const error = new IncompleteListError("page_error", { cause });
  assert.ok(error instanceof Error);
  assert.equal(error.name, "IncompleteListError");
  assert.equal(error.reason, "page_error");
  assert.equal(error.cause, cause);
  assert.match(error.message, /could not load in full/);
});

test("an incomplete list becomes an error status with no rows in the body", () => {
  const message = "Some files couldn't load.";
  for (const reason of ["page_error", "aborted"] as const) {
    assert.deepEqual(
      incompleteListFailure(new IncompleteListError(reason), message),
      { status: 503, body: { error: message, code: LIST_INCOMPLETE_CODE } },
    );
  }
  assert.deepEqual(
    incompleteListFailure(new IncompleteListError("too_many_rows"), message),
    { status: 500, body: { error: message, code: LIST_INCOMPLETE_CODE } },
  );
  assert.equal(LIST_INCOMPLETE_CODE, "LIST_INCOMPLETE");
  assert.equal(incompleteListFailure(new Error("other"), message), null);
  assert.equal(incompleteListFailure("not an error", message), null);
});

test("the resolve and ZIP routes' loader settles to whole lists or to an error status, never a partial body", async () => {
  const folders = fakeTable(rowsOf(1_500));
  const documents = fakeTable(rowsOf(5_500), { failOnCall: 3 });

  const failed = await loadWholeLists(
    Promise.all([
      fetchAllRows(folders.fetchPage),
      fetchAllRows(documents.fetchPage),
    ]),
    "This room's files couldn't load.",
  );
  assert.equal(failed.ok, false);
  assert.ok(!failed.ok);
  assert.deepEqual(failed.failure, {
    status: 503,
    body: {
      error: "This room's files couldn't load.",
      code: LIST_INCOMPLETE_CODE,
    },
  });
  assert.equal(failed.error.reason, "page_error");
  assert.equal(failed.error.cause, documents.failure);
  assert.equal("lists" in failed, false);
  assert.deepEqual(Object.keys(failed.failure.body).sort(), ["code", "error"]);

  const loaded = await loadWholeLists(
    Promise.all([
      fetchAllRows(fakeTable(rowsOf(1_500)).fetchPage),
      fetchAllRows(fakeTable(rowsOf(5_000)).fetchPage),
    ]),
    "unused",
  );
  assert.equal(loaded.ok, true);
  assert.ok(loaded.ok);
  assert.equal(loaded.lists[0].length, 1_500);
  assert.equal(loaded.lists[1].length, 5_000);

  // Anything that is not an incomplete list is not this helper's to answer.
  const bug = new TypeError("bug");
  await assert.rejects(
    loadWholeLists(Promise.reject(bug), "unused"),
    (error: unknown) => error === bug,
  );
});

test("the access rules dialog's loader runs on fetchAllRows and keeps its abort and error contract", async () => {
  // More than 20,000 rows is refused like every other list.
  const huge = rowsOf(20_001);
  await assert.rejects(
    collectPaginatedAlcMetadata<Row>({
      signal: new AbortController().signal,
      fetchPage: async ({ from, to }) => ({
        rows: huge.slice(from, to + 1),
        error: null,
      }),
    }),
    isIncomplete("too_many_rows"),
  );

  // A failed page still surfaces the page's own error, and an abort the
  // signal's AbortError, so the dialog stays silent on cancellation.
  const pageFailure = new Error("folder page failed");
  await assert.rejects(
    collectPaginatedAlcMetadata<Row>({
      signal: new AbortController().signal,
      fetchPage: async () => ({ rows: null, error: pageFailure }),
    }),
    (error: unknown) => error === pageFailure,
  );
  const controller = new AbortController();
  await assert.rejects(
    collectPaginatedAlcMetadata<Row>({
      signal: controller.signal,
      fetchPage: async () => {
        controller.abort();
        return { rows: [], error: new Error("aborted response") };
      },
    }),
    (error: unknown) =>
      error instanceof DOMException && error.name === "AbortError",
  );
});

// A `<button type="button">` whose label ends with `label`. Attribute values
// may hold `>` (Tailwind's `has-[>svg]:` classes), so quoted values are
// skipped whole.
const buttonWithText = (label: string): RegExp =>
  new RegExp(
    `<button\\b(?:[^>"]|"[^"]*")*\\btype="button"(?:[^>"]|"[^"]*")*>[\\s\\S]*?${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</button>`,
  );

const decodeHtml = (html: string): string =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

test("O6: the owner's list that could not load in full shows an error and a retry", () => {
  const html = decodeHtml(
    renderToStaticMarkup(
      React.createElement(FileListLoadError, { onRetry: () => undefined }),
    ),
  );
  assert.match(html, /role="alert"/);
  assert.ok(html.includes("Some files couldn't load."));
  assert.match(html, buttonWithText("Try again"));
  assert.match(html, /aria-hidden="true"/);
});

test("V4: a room's list that could not load in full shows an error and a retry in every viewer language", () => {
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const { messages } = getPublicMessages(language);
    const html = decodeHtml(
      renderToStaticMarkup(
        React.createElement(PublicMessagesProvider, {
          language,
          children: React.createElement(PublicRoomListFailure, {
            onRetry: () => undefined,
          }),
        }),
      ),
    );
    assert.match(html, /role="alert"/, language);
    assert.ok(html.includes(messages.roomListFailed), language);
    assert.match(html, buttonWithText(messages.tryAgain), language);
  }
});

/* ------------------------------------------------------------------------ *
 * Every room list named in DK-14 pages through fetchAllRows.
 * ------------------------------------------------------------------------ */

const readSource = async (path: string): Promise<string> =>
  readFile(new URL(`../../${path}`, import.meta.url), "utf8");

type ListQuery = { table: string; text: string; paged: boolean; line: number };

const SINGLE_ROW_OR_WRITE =
  /\.(?:single|maybeSingle|insert|update|upsert|delete)\(|\.eq\("id",/;

/**
 * Every `.from("documents" | "folders")` read that returns a list, with the
 * whole method chain it heads and whether it runs inside `fetchAllRows`.
 */
const findListQueries = (path: string, source: string): ListQuery[] => {
  const sourceFile = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const queries: ListQuery[] = [];
  const visit = (node: ts.Node, paged: boolean): void => {
    const insideFetchAll =
      paged ||
      (ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "fetchAllRows");
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "from" &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!) &&
      ["documents", "folders"].includes(node.arguments[0].text)
    ) {
      let chain: ts.Node = node;
      while (
        chain.parent &&
        (ts.isPropertyAccessExpression(chain.parent) ||
          (ts.isCallExpression(chain.parent) &&
            chain.parent.expression === chain))
      ) {
        chain = chain.parent;
      }
      const text = chain.getText(sourceFile);
      if (/\.select\(/.test(text) && !SINGLE_ROW_OR_WRITE.test(text)) {
        queries.push({
          table: node.arguments[0].text,
          text,
          paged: insideFetchAll,
          line:
            sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, insideFetchAll));
  };
  visit(sourceFile, false);
  return queries;
};

const LIST_CALL_SITES: ReadonlyArray<{
  path: string;
  lists: Record<"documents" | "folders", number>;
}> = [
  {
    path: "src/components/pages/DocumentsClient.tsx",
    lists: { documents: 1, folders: 1 },
  },
  {
    path: "src/app/api/public/links/resolve/route.ts",
    lists: { documents: 1, folders: 2 },
  },
  {
    path: "src/app/api/public/links/file/route.ts",
    lists: { documents: 0, folders: 1 },
  },
  {
    path: "src/components/pages/DataRoomAnalyticsClient.tsx",
    lists: { documents: 1, folders: 0 },
  },
  {
    path: "src/app/api/public/links/download-zip/route.ts",
    lists: { documents: 1, folders: 1 },
  },
  {
    path: "src/app/api/data-rooms/download-zip/route.ts",
    lists: { documents: 1, folders: 1 },
  },
  // Review round 1 (G2): the single-file routes judge folder rules on the
  // room's whole folder tree too.
  {
    path: "src/app/api/public/links/download/route.ts",
    lists: { documents: 0, folders: 1 },
  },
  {
    path: "src/app/api/public/links/signed-url/route.ts",
    lists: { documents: 0, folders: 1 },
  },
  {
    path: "src/app/api/public/links/watermark/route.ts",
    lists: { documents: 0, folders: 1 },
  },
  // Review round 1 (G3): the merged PDF takes its files from the whole list.
  {
    path: "src/app/api/public/links/download-merged/route.ts",
    lists: { documents: 1, folders: 1 },
  },
  // Review round 2 (R28): a folder move checks for a cycle and a taken name
  // on the scope's whole folder list.
  {
    path: "src/app/api/folders/move/route.ts",
    lists: { documents: 0, folders: 1 },
  },
];

for (const site of LIST_CALL_SITES) {
  test(`${site.path} loads every room list in full, ordered by id`, async () => {
    const queries = findListQueries(site.path, await readSource(site.path));
    for (const table of ["documents", "folders"] as const) {
      assert.equal(
        queries.filter((query) => query.table === table).length,
        site.lists[table],
        `${site.path} ${table} list reads`,
      );
    }
    for (const query of queries) {
      const where = `${site.path}:${query.line}`;
      assert.ok(
        query.paged,
        `${where} reads a ${query.table} list outside fetchAllRows`,
      );
      assert.match(query.text, /\.order\("id", \{ ascending: true \}\)/, where);
      assert.match(query.text, /\.range\(from, to\)/, where);
    }
  });
}

test("room analytics pages every per-file metric list, so files past row 1,000 keep their numbers", async () => {
  const source = await readSource(
    "src/components/pages/DataRoomAnalyticsClient.tsx",
  );
  for (const rpc of [
    "get_documents_metrics_v2",
    "get_documents_page_attention_v2",
    "get_documents_viewer_insights_v2",
    "get_documents_viewer_pages_v2",
  ]) {
    assert.match(
      source,
      new RegExp(
        `fetchAllRows\\([\\s\\S]{0,200}?supabase[\\s\\S]{0,40}?\\.rpc\\("${rpc}"[\\s\\S]*?\\.order\\([\\s\\S]*?\\.range\\(from, to\\)`,
      ),
      rpc,
    );
  }
});

test("the access rules dialog's loader delegates to fetchAllRows", async () => {
  const source = await readSource(
    "src/modules/public-links/alcMetadataLoader.ts",
  );
  assert.match(source, /from "@\/lib\/pagedQuery"/);
  assert.match(source, /fetchAllRows(<\w+>)?\(/);
});

test("the room resolve answers an incomplete list with an error before it grants access or spends an open-once link", async () => {
  const source = await readSource("src/app/api/public/links/resolve/route.ts");
  const room = source.slice(
    source.indexOf("const resolveDataRoom = async"),
    source.indexOf("const resolveDataRoomDocument = async"),
  );
  const failure = room.indexOf("if (!roomLists.ok)");
  assert.ok(failure > 0, "resolveDataRoom checks its lists");
  assert.match(
    room.slice(failure, failure + 600),
    /NextResponse\.json\(\s*\{\s*\.\.\.roomLists\.failure\.body,\s*public_language: publicLanguage,?\s*\},\s*\{ status: roomLists\.failure\.status \}/,
  );
  assert.ok(failure < room.indexOf("setAccessCookie("));
  assert.ok(failure < room.indexOf("consumeOpenOnceLink("));
  assert.doesNotMatch(room, /Failed to load (folders|documents)/);

  const roomDocument = source.slice(
    source.indexOf("const resolveDataRoomDocument = async"),
  );
  const folderFailure = roomDocument.indexOf("if (!alcFolders.ok)");
  assert.ok(
    folderFailure > 0,
    "the room file's access check checks its folders",
  );
  assert.ok(folderFailure < roomDocument.indexOf("setAccessCookie("));
  assert.ok(folderFailure < roomDocument.indexOf("consumeOpenOnceLink("));
});

for (const path of [
  "src/app/api/public/links/download-zip/route.ts",
  "src/app/api/data-rooms/download-zip/route.ts",
]) {
  test(`${path} answers an incomplete list with an error before any ZIP byte`, async () => {
    const source = await readSource(path);
    const failure = source.indexOf("if (!roomLists.ok)");
    assert.ok(failure > 0);
    assert.match(
      source.slice(failure, failure + 600),
      /return NextResponse\.json\(roomLists\.failure\.body, \{\s*status: roomLists\.failure\.status,?\s*\}\)/,
    );
    assert.ok(failure < source.indexOf("prepareZipEntries("));
    assert.ok(failure < source.indexOf("createStreamingZip("));
  });
}

for (const [path, releases] of [
  [
    "src/app/api/public/links/download/route.ts",
    ["await resolvePublicDirectAsset(", "await presignGetObject("],
  ],
  [
    "src/app/api/public/links/signed-url/route.ts",
    ["await resolvePublicDirectAsset(", "await presignGetObject("],
  ],
  [
    "src/app/api/public/links/watermark/route.ts",
    ["await presignGetObject(", "buildWatermarkPayload("],
  ],
] as const) {
  test(`${path} answers an incomplete folder list with LIST_INCOMPLETE before it releases anything`, async () => {
    const source = await readSource(path);
    const failure = source.indexOf("if (!alcFolders.ok)");
    assert.ok(failure > 0, "the route checks the folder list");
    assert.match(
      source.slice(failure, failure + 600),
      /return NextResponse\.json\(alcFolders\.failure\.body, \{\s*status: alcFolders\.failure\.status,?\s*\}\)/,
    );
    for (const release of releases) {
      assert.ok(source.indexOf(release) > 0, release);
      assert.ok(failure < source.indexOf(release), release);
    }
  });
}

test("the merged PDF answers an incomplete list with LIST_INCOMPLETE and counts MAX_MERGE_DOCS on the whole list", async () => {
  const source = await readSource(
    "src/app/api/public/links/download-merged/route.ts",
  );
  const firstWork = source.indexOf("preflightMergeInput(document");
  assert.ok(firstWork > 0, "the merge preflights its inputs");
  for (const list of ["roomDocuments", "alcFolders"]) {
    const failure = source.indexOf(`if (!${list}.ok)`);
    assert.ok(failure > 0, `the route checks ${list}`);
    assert.match(
      source.slice(failure, failure + 600),
      new RegExp(
        `return NextResponse\\.json\\(${list}\\.failure\\.body, \\{\\s*status: ${list}\\.failure\\.status,?\\s*\\}\\)`,
      ),
      list,
    );
    assert.ok(failure < firstWork, `${list} fails before any merge work`);
  }
  assert.doesNotMatch(source, /Unable to load documents/);
  const wholeList = source.indexOf("roomDocuments.lists");
  const limit = source.indexOf("documents.length > MAX_MERGE_DOCS");
  assert.ok(
    wholeList > 0 && limit > wholeList,
    "the limit counts the whole list",
  );
});

test("the owner's list shows O6 instead of a partial or empty list, and never caches a failed load", async () => {
  const source = await readSource("src/components/pages/DocumentsClient.tsx");
  assert.match(source, /<FileListLoadError[\s\S]*?onRetry=/);
  assert.match(source, /listLoadFailed \? \(\s*<FileListLoadError/);
  assert.match(
    source,
    /setListLoadFailed\(true\);\s*setDocuments\(\[\]\);\s*setFolderList\(\[\]\);/,
  );
  assert.match(source, /invalidateDocumentsClientCache\(documentsCacheKey\)/);
  assert.match(source, /if \(isLoading \|\| listLoadFailed\) return;/);
  assert.match(
    source,
    /showFolderEmptyState =\s*!isLoading && !listLoadFailed && isEmpty && !isCreatingFolder/,
  );
});

test("room analytics shows O6 instead of empty or partial numbers when a list fails", async () => {
  const source = await readSource(
    "src/components/pages/DataRoomAnalyticsClient.tsx",
  );
  assert.match(source, /<FileListLoadError[\s\S]*?onRetry=/);
  assert.match(
    source,
    /const analyticsListFailed = documentsLoadFailed \|\| metricsLoadFailed;/,
  );
  assert.match(source, /analyticsListFailed \? null : hasAnalytics \?/);
  assert.match(
    source,
    /analyticsListFailed \? null : documentMetrics\.length === 0 \?/,
  );
});

test("the room viewer shows V4 for an incomplete list, from the resolve and from a ZIP", async () => {
  const source = await readSource(
    "src/components/pages/PublicDataRoomViewerClient.tsx",
  );
  assert.match(
    source,
    /if \(error === LIST_INCOMPLETE_CODE\) \{\s*return <PublicRoomListFailure onRetry=\{\(\) => void runResolve\(\)\} \/>;/,
  );
  assert.match(
    source,
    /payload\?\.code === LIST_INCOMPLETE_CODE\s*\?\s*messages\.messages\.roomListFailed/,
  );
});
