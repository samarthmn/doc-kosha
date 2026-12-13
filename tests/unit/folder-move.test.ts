import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { LIST_INCOMPLETE_CODE, fetchAllRows } from "@/lib/pagedQuery";
import {
  FOLDER_LIST_INCOMPLETE_MESSAGE,
  decideFolderMove,
  type FolderMoveDecision,
  type ScopeFolder,
} from "@/modules/documents/server/folderMove";

// Review round 2 (R28): moving a folder checks its scope's whole folder list,
// not the first 1,000 rows the API returns for one request, and refuses the
// move when that list cannot load in full.

const routeSource = readFileSync(
  new URL("../../src/app/api/folders/move/route.ts", import.meta.url),
  "utf8",
);

const folderId = (index: number): string =>
  `folder-${String(index).padStart(5, "0")}`;

/**
 * 1,500 folders of one scope, ordered by id as the route asks for them. The
 * moved folder is row 5. Its child is row 1,200 and that child's child is row
 * 1,400, so its subtree lies wholly past row 1,000. Every other folder is at
 * the top level and named after its row.
 */
const MOVED = folderId(5);
const CHILD_PAST_1000 = folderId(1_200);
const GRANDCHILD_PAST_1000 = folderId(1_400);
const UNRELATED_PAST_1000 = folderId(1_300);

const scopeFolders = (): ScopeFolder[] =>
  Array.from({ length: 1_500 }, (_, index) => {
    const id = folderId(index);
    const parent =
      id === CHILD_PAST_1000
        ? MOVED
        : id === GRANDCHILD_PAST_1000
          ? CHILD_PAST_1000
          : null;
    return { id, name: `Folder ${index}`, parent_folder_id: parent };
  });

/** The same folders with the moved folder inside an unrelated folder. */
const scopeWithMovedNested = (): ScopeFolder[] =>
  scopeFolders().map((folder) =>
    folder.id === MOVED
      ? { ...folder, parent_folder_id: UNRELATED_PAST_1000 }
      : folder,
  );

/**
 * A folders table behind an API that returns at most 1,000 rows per request,
 * as PostgREST does. `failOnCall` makes that request answer with an error.
 */
const cappedTable = (
  rows: readonly ScopeFolder[],
  options: { failOnCall?: number } = {},
) => {
  let calls = 0;
  const fetchPage = async (from: number, to: number) => {
    calls += 1;
    if (options.failOnCall === calls) {
      return { data: null, error: new Error(`request ${calls} failed`) };
    }
    return {
      data: rows.slice(from, Math.min(to + 1, from + 1_000)),
      error: null,
    };
  };
  return { fetchPage, calls: () => calls };
};

const move = (
  destinationParentId: string | null,
  rows: readonly ScopeFolder[] = scopeFolders(),
  folderName = "Folder 5",
): Promise<FolderMoveDecision> =>
  decideFolderMove({
    folderId: MOVED,
    folderName,
    destinationParentId,
    scopeFolders: fetchAllRows(cappedTable(rows).fetchPage),
  });

const INTO_ITSELF = {
  ok: false,
  status: 400,
  body: { error: "Cannot move a folder into itself." },
};

const NAME_TAKEN = {
  ok: false,
  status: 409,
  body: { error: "A folder with this name already exists in this location." },
};

/** The refusal for a folder list that could not load in full. */
const listRefusal = (decision: FolderMoveDecision) => {
  if (decision.ok || !("error" in decision)) {
    assert.fail(`expected a list refusal, got ${JSON.stringify(decision)}`);
  }
  assert.deepEqual(decision.body, {
    error: FOLDER_LIST_INCOMPLETE_MESSAGE,
    code: LIST_INCOMPLETE_CODE,
  });
  return decision;
};

test("a move into a descendant past row 1,000 is refused", async () => {
  assert.deepEqual(await move(GRANDCHILD_PAST_1000), INTO_ITSELF);
  assert.deepEqual(await move(CHILD_PAST_1000), INTO_ITSELF);
  assert.deepEqual(await move(MOVED), INTO_ITSELF);

  // The control: the first 1,000 rows alone, all that one request returns,
  // do not show the subtree, so a check on them would let the move through.
  assert.deepEqual(
    await decideFolderMove({
      folderId: MOVED,
      folderName: "Folder 5",
      destinationParentId: GRANDCHILD_PAST_1000,
      scopeFolders: Promise.resolve(scopeFolders().slice(0, 1_000)),
    }),
    { ok: true },
  );
});

test("a folder list that cannot load in full refuses the move with LIST_INCOMPLETE", async () => {
  const failedPage = listRefusal(
    await decideFolderMove({
      folderId: MOVED,
      folderName: "Folder 5",
      destinationParentId: UNRELATED_PAST_1000,
      scopeFolders: fetchAllRows(
        cappedTable(scopeFolders(), { failOnCall: 2 }).fetchPage,
      ),
    }),
  );
  assert.equal(failedPage.status, 503);
  // The reason stays on the server, for its log.
  assert.equal(failedPage.error.reason, "page_error");

  const rejected = listRefusal(
    await decideFolderMove({
      folderId: MOVED,
      folderName: "Folder 5",
      destinationParentId: null,
      scopeFolders: fetchAllRows<ScopeFolder>(async () => {
        throw new Error("network down");
      }),
    }),
  );
  assert.equal(rejected.status, 503);

  const tooMany = listRefusal(
    await decideFolderMove({
      folderId: MOVED,
      folderName: "Folder 5",
      destinationParentId: null,
      scopeFolders: fetchAllRows(cappedTable(scopeFolders()).fetchPage, {
        maxRows: 1_499,
      }),
    }),
  );
  assert.equal(tooMany.status, 500);
  assert.equal(tooMany.error.reason, "too_many_rows");
});

test("a legal move is allowed, into a folder past row 1,000 and to the top level", async () => {
  const table = cappedTable(scopeFolders());
  assert.deepEqual(
    await decideFolderMove({
      folderId: MOVED,
      folderName: "Folder 5",
      destinationParentId: UNRELATED_PAST_1000,
      scopeFolders: fetchAllRows(table.fetchPage),
    }),
    { ok: true },
  );
  // Two pages of rows and the empty page that ends the list.
  assert.equal(table.calls(), 3);

  assert.deepEqual(await move(null, scopeWithMovedNested()), { ok: true });
});

test("a name already used in the destination is refused, ignoring case and spaces", async () => {
  const rows = scopeFolders().map((folder) =>
    folder.id === folderId(1_450)
      ? {
          ...folder,
          name: "  q3 REPORTS ",
          parent_folder_id: UNRELATED_PAST_1000,
        }
      : folder,
  );
  assert.deepEqual(
    await move(UNRELATED_PAST_1000, rows, "Q3 reports"),
    NAME_TAKEN,
  );
  // The same name in another folder does not block the move.
  assert.deepEqual(await move(folderId(1_460), rows, "Q3 reports"), {
    ok: true,
  });
  // At the top level, past row 1,000, "Folder 1100" is taken.
  assert.deepEqual(
    await move(null, scopeWithMovedNested(), "folder 1100"),
    NAME_TAKEN,
  );
});

test("the move route decides on the scope's whole folder list before it moves anything", () => {
  const decision = routeSource.indexOf("decideFolderMove(");
  assert.ok(decision > 0, "the route asks decideFolderMove");
  assert.match(
    routeSource.slice(decision),
    /^decideFolderMove\(\{[\s\S]*?scopeFolders: fetchAllRows/,
    "the scope's folders load through fetchAllRows",
  );
  assert.ok(
    decision < routeSource.indexOf(".update({ parent_folder_id"),
    "the decision comes before the update",
  );
  assert.match(
    routeSource,
    /if \(!decision\.ok\) \{[\s\S]*?return NextResponse\.json\(decision\.body, \{\s*status: decision\.status,?\s*\}\);/,
    "a refusal answers with the decision's status and body",
  );
  // One whole list serves both checks; no other folder list is read.
  assert.doesNotMatch(
    routeSource,
    /buildDescendantSet|siblingsQuery|scopeQuery/,
  );
});
