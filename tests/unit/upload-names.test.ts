import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  defaultConflictAction,
  describeExistingFileVersion,
  describeFolderLocation,
  requestUploadConflicts,
  settleUploadNames,
  uploadPathOf,
  type UploadConflict,
} from "@/components/documents/uploadNames";
import {
  announceUploadEnded,
  getUploadedCount,
  recordUploadedDocument,
  subscribeToUploadEnd,
} from "@/modules/documents/uploadedDocuments";
import { versioningConflictsSchema } from "@/modules/document-versioning/server/schemas";

// One upload stores every file under its own name, asks about any number of
// files, and tells the open file list when it ends.

const makeFile = (path: string, content = path): File => {
  const file = new File([content], path.split("/").at(-1)!, {
    type: "application/pdf",
    lastModified: 1_700_000_000_000,
  });
  Object.defineProperty(file, "webkitRelativePath", {
    value: path.includes("/") ? path : "",
  });
  return file;
};

/** A destination that already holds the given paths. */
const destinationWith = (...paths: string[]) => {
  const used = new Set(paths.map((path) => path.toLowerCase()));
  const calls: string[][] = [];
  const check = async (files: File[]) => {
    calls.push(files.map(uploadPathOf));
    const found = new Map<number, UploadConflict>();
    files.forEach((file, index) => {
      const path = uploadPathOf(file);
      if (!used.has(path.toLowerCase())) return;
      found.set(index, {
        clientFileKey: path,
        existingDocumentId: `id of ${path.toLowerCase()}`,
        existingTitle: file.name,
        existingUpdatedAt: "2026-01-01T00:00:00Z",
        sameNameCount: 1,
        destinationFolderId: null,
      });
    });
    return found;
  };
  return { check, calls };
};

test("files with different names keep them", async () => {
  const files = [makeFile("a.pdf"), makeFile("Deals/a.pdf")];
  const settled = await settleUploadNames(files, destinationWith().check);
  assert.deepEqual(settled.files, files);
  assert.deepEqual(settled.numberedNames, []);
  assert.deepEqual(settled.conflicts, []);
});

test("two files with one name are both stored, the second with a number", async () => {
  const settled = await settleUploadNames(
    [
      makeFile("report.pdf", "first"),
      makeFile("Report.PDF", "second"),
      makeFile("report (1).pdf", "third"),
      makeFile("Deals/report.pdf", "fourth"),
      makeFile("deals/report.pdf", "fifth"),
    ],
    destinationWith().check,
  );
  assert.deepEqual(settled.files.map(uploadPathOf), [
    "report.pdf",
    "Report (2).PDF",
    "report (1).pdf",
    "Deals/report.pdf",
    "deals/report (1).pdf",
  ]);
  assert.deepEqual(await Promise.all(settled.files.map((f) => f.text())), [
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
  ]);
  assert.equal(settled.files[1]!.type, "application/pdf");
  assert.deepEqual(settled.numberedNames, ["Report (2).PDF", "report (1).pdf"]);
});

test("a numbered file never replaces a document; the first one is reviewed", async () => {
  const { check, calls } = destinationWith(
    "report.pdf",
    "report (1).pdf",
    "report (2).pdf",
  );
  const settled = await settleUploadNames(
    [makeFile("report.pdf", "first"), makeFile("report.pdf", "second")],
    check,
  );
  assert.deepEqual(settled.files.map(uploadPathOf), [
    "report.pdf",
    "report (3).pdf",
  ]);
  assert.deepEqual(
    settled.conflicts.map((conflict) => conflict.existingDocumentId),
    ["id of report.pdf"],
  );
  // Only the names that changed are checked again.
  assert.deepEqual(calls.slice(1), [["report (2).pdf"], ["report (3).pdf"]]);
});

test("a long name keeps its extension and the length limit", async () => {
  const name = `${"a".repeat(251)}.pdf`;
  const settled = await settleUploadNames(
    [makeFile(name), makeFile(name)],
    destinationWith().check,
  );
  assert.equal(settled.files[1]!.name, `${"a".repeat(247)} (1).pdf`);
});

const WORKSPACE = "11111111-1111-4111-8111-111111111111";

test("an upload of more than 500 files is checked in parts the server accepts", async (t) => {
  const sizes: number[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const request = versioningConflictsSchema.parse(
        JSON.parse(String(init.body)),
      );
      sizes.push(request.files.length);
      return Response.json({
        conflicts: request.files
          .filter((file) => file.filename === "f1200.pdf")
          .map((file) => ({
            clientFileKey: file.clientFileKey,
            existingDocumentId: "existing",
            existingTitle: "f1200.pdf",
            existingUpdatedAt: "2026-01-01T00:00:00Z",
            sameNameCount: 1,
            destinationFolderId: null,
          })),
        nonConflicts: [],
      });
    },
  );
  const conflicts = await requestUploadConflicts({
    workspaceId: WORKSPACE,
    dataRoomId: null,
    baseFolderId: null,
    files: Array.from({ length: 1_201 }, (_, i) => makeFile(`Big/f${i}.pdf`)),
  });
  assert.deepEqual(sizes, [500, 500, 201]);
  assert.deepEqual([...conflicts.keys()], [1_200]);
  assert.equal(conflicts.get(1_200)!.clientFileKey, "Big/f1200.pdf");
});

test("a part that cannot be checked stops the upload with the server's message", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Forbidden" }, { status: 403 }),
  );
  await assert.rejects(
    requestUploadConflicts({
      workspaceId: WORKSPACE,
      dataRoomId: null,
      baseFolderId: null,
      files: [makeFile("a.pdf")],
    }),
    { name: "UploadNameCheckError", message: "Forbidden" },
  );
});

test("the review says where the existing file is", () => {
  const folders = [
    { id: "a", name: "Contracts", parent_folder_id: null },
    { id: "b", name: "2026", parent_folder_id: "a" },
  ];
  const at = (id: string | null) =>
    describeFolderLocation(id, folders, "My Documents");
  assert.equal(at(null), "My Documents");
  assert.equal(at("b"), "My Documents / Contracts / 2026");
});

test("the review starts on Replace only when one file has the name", () => {
  assert.equal(defaultConflictAction({ sameNameCount: 1 }), "replace");
  assert.equal(defaultConflictAction({ sameNameCount: 2 }), "keep");
});

test("the review says when the existing file was changed and which one it is", () => {
  const existingUpdatedAt = "2026-05-01T10:00:00Z";
  const shown = new Date(existingUpdatedAt).toLocaleString();
  assert.equal(
    describeExistingFileVersion({ existingUpdatedAt, sameNameCount: 1 }),
    `Updated ${shown}`,
  );
  assert.equal(
    describeExistingFileVersion({ existingUpdatedAt, sameNameCount: 3 }),
    `Updated ${shown}. This is the most recently updated of 3 files with this name.`,
  );
});

test("an ended upload reaches the list that is open now, in its own scope", () => {
  const heard: string[] = [];
  const left = subscribeToUploadEnd("room", () => heard.push("left page"));
  left();
  const open = subscribeToUploadEnd("room", () => heard.push("open page"));
  const other = subscribeToUploadEnd(null, () => heard.push("documents"));
  announceUploadEnded("room");
  assert.deepEqual(heard, ["open page"]);
  open();
  other();
});

test("a stored file makes lists loaded before it out of date", () => {
  const loadedAt = getUploadedCount("room");
  recordUploadedDocument("room");
  assert.notEqual(getUploadedCount("room"), loadedAt);
  assert.equal(getUploadedCount(null), 0);
});

const readSource = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("the review box uses the default choice and shows the file's last change", () => {
  const source = readSource("src/components/documents/UploadModal.tsx");
  assert.match(source, /action: defaultConflictAction\(conflict\)/);
  assert.match(source, /\{describeExistingFileVersion\(row\)\}/);
});

test("the upload queue replaces only what the person chose and reports to the lists", () => {
  const source = readSource("src/components/providers/UploadQueueProvider.tsx");
  assert.doesNotMatch(source, /versioning\/conflicts/);
  assert.match(source, /recordUploadedDocument\(item\.dataRoomId \?\? null\)/);
  assert.match(
    source,
    /await Promise\.all\(taskPromises\);\s*announceUploadEnded\(dataRoomId \?\? null\);/,
  );
});

test("the file list shows every stored file and refreshes when an upload ends", () => {
  const source = readSource("src/components/pages/DocumentsClient.tsx");
  assert.match(source, /setDocuments\(docs\)/);
  assert.match(source, /subscribeToUploadEnd\(dataRoomId,/);
  assert.match(
    source,
    /loadedUploadedCountRef\.current !== getUploadedCount\(dataRoomId\)/,
  );
});

test("creating a folder under a used name says so and keeps the line open", () => {
  const source = readSource("src/components/pages/DocumentsClient.tsx");
  const start = source.indexOf("const submitInlineCreate = async");
  const create = source.slice(start, source.indexOf("// Breadcrumbs", start));
  assert.match(
    create,
    /if \(dup\) \{\s*showError\("A folder with this name already exists in this location\."\);\s*return;/,
  );
  assert.match(create, /error\?\.code === "23505"/);
});
