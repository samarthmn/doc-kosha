import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { afterEach, beforeEach } from "node:test";

import {
  installFakePostgrest,
  type FakeRow,
  type FakeTables,
} from "./helpers/fakePostgrest";

// An upload replaces only a document that lives in the folder the file goes
// to, one folder never gets two documents with one name, and the duplicate
// check reads the whole room.

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  // Nothing listens here: only the in-memory API below may answer.
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://127.0.0.1:9",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  SUPABASE_SERVICE_ROLE_KEY: "dummy",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
  UPLOAD_FINISH_MODE: "server",
});

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const DOCUMENT = "33333333-3333-4333-8333-333333333333";
const FOLDER_A = "44444444-4444-4444-8444-444444444444";
const FOLDER_B = "55555555-5555-4555-8555-555555555555";
const ROOM = "66666666-6666-4666-8666-666666666666";
const PDF = Buffer.from("%PDF-1.7\n%%EOF\n");

const nodeRequire = createRequire(import.meta.url);
const stubModule = (specifier: string, exports: Record<string, unknown>) => {
  const path = nodeRequire.resolve(specifier);
  nodeRequire.cache[path] = {
    id: path,
    filename: path,
    loaded: true,
    exports,
  } as unknown as NodeJS.Module;
};

const deletedObjects: string[] = [];
// The "server-only" marker throws outside a Next server build.
stubModule("server-only", {});
stubModule("../../src/server/storage/index.ts", {
  deleteObject: async ({ path }: { path: string }) => {
    deletedObjects.push(path);
    return { ok: true, status: 204 };
  },
  headObject: async () => ({
    ok: true,
    status: 200,
    contentLength: PDF.byteLength,
  }),
  downloadToBuffer: async () => ({ ok: true, status: 200, buffer: PDF }),
});
// The signed-in member: may edit, and reads and writes the same tables.
stubModule("../../src/lib/supabase/serverClient.ts", {
  createSupabaseServerClient: async () => {
    const { createSupabaseServiceClient } =
      await import("@/lib/supabase/serviceClient");
    const client = createSupabaseServiceClient();
    return {
      auth: {
        getUser: async () => ({ data: { user: { id: USER } }, error: null }),
      },
      rpc: async () => ({ data: true, error: null }),
      from: client.from.bind(client),
    };
  },
});

const documentRow = (row: FakeRow): FakeRow => ({
  workspace_id: WORKSPACE,
  data_room_id: null,
  folder_id: null,
  title: "NDA.pdf",
  file_type: "pdf",
  storage_path: `workspaces/${WORKSPACE}/folders/root/old.pdf`,
  converted_storage_path: null,
  conversion_status: "completed",
  size_bytes: 10,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  created_by: USER,
  ...row,
});

const folderRow = (row: FakeRow): FakeRow => ({
  workspace_id: WORKSPACE,
  data_room_id: null,
  parent_folder_id: null,
  ...row,
});

let tables: FakeTables;
let fake: ReturnType<typeof installFakePostgrest>;

beforeEach(() => {
  deletedObjects.length = 0;
  tables = {};
  fake = installFakePostgrest(tables);
});
afterEach(() => fake.restore());

const file = (relativePath: string, clientFileKey = relativePath) => ({
  clientFileKey,
  relativePath,
  filename: relativePath.split("/").at(-1)!,
});

const checkNames = async (options: {
  paths: string[];
  dataRoomId?: string | null;
  baseFolderId?: string | null;
}) => {
  const { getConflictResolution } =
    await import("@/modules/document-versioning");
  return getConflictResolution({
    workspaceId: WORKSPACE,
    dataRoomId: options.dataRoomId ?? null,
    baseFolderId: options.baseFolderId ?? null,
    files: options.paths.map((path, index) => file(path, String(index))),
  });
};

/* ------------------------------------------------------------------------ *
 * The duplicate check
 * ------------------------------------------------------------------------ */

for (const dataRoomId of [null, ROOM]) {
  const scope = dataRoomId ? "a data room" : "documents";

  test(`${scope}: a file in a folder that does not exist yet is new`, async () => {
    tables.documents = [
      documentRow({ id: DOCUMENT, data_room_id: dataRoomId }),
    ];
    const { conflicts, nonConflicts } = await checkNames({
      paths: ["Contracts/NDA.pdf", "Contracts/2026/NDA.pdf"],
      dataRoomId,
    });
    assert.deepEqual(conflicts, []);
    assert.equal(nonConflicts.length, 2);
  });

  test(`${scope}: only a missing deeper folder also makes the file new`, async () => {
    tables.folders = [
      folderRow({ id: FOLDER_A, name: "Contracts", data_room_id: dataRoomId }),
    ];
    tables.documents = [
      documentRow({ id: "top", data_room_id: dataRoomId }),
      documentRow({
        id: "in-contracts",
        data_room_id: dataRoomId,
        folder_id: FOLDER_A,
      }),
    ];
    const { conflicts } = await checkNames({
      paths: ["Contracts/2026/NDA.pdf", "contracts/nda.pdf", "NDA.pdf"],
      dataRoomId,
    });
    assert.deepEqual(
      conflicts.map((row) => [
        row.clientFileKey,
        row.existingDocumentId,
        row.destinationFolderId,
      ]),
      [
        ["1", "in-contracts", FOLDER_A],
        ["2", "top", null],
      ],
    );
  });

  test(`${scope}: an upload into an existing folder is checked in that folder`, async () => {
    tables.folders = [
      folderRow({ id: FOLDER_A, name: "Deals", data_room_id: dataRoomId }),
      folderRow({ id: FOLDER_B, name: "Contracts", data_room_id: dataRoomId }),
    ];
    tables.documents = [
      documentRow({ id: "top", data_room_id: dataRoomId }),
      documentRow({
        id: "in-deals",
        data_room_id: dataRoomId,
        folder_id: FOLDER_A,
      }),
      documentRow({
        id: "in-top-contracts",
        data_room_id: dataRoomId,
        folder_id: FOLDER_B,
      }),
    ];
    const { conflicts } = await checkNames({
      paths: ["Contracts/NDA.pdf", "NDA.pdf"],
      dataRoomId,
      baseFolderId: FOLDER_A,
    });
    assert.deepEqual(
      conflicts.map((row) => [row.clientFileKey, row.existingDocumentId]),
      [["1", "in-deals"]],
    );
  });
}

test("one existing document is offered for replacement once per check", async () => {
  tables.documents = [documentRow({ id: DOCUMENT })];
  const { conflicts, nonConflicts } = await checkNames({
    paths: ["NDA.pdf", "nda.pdf"],
  });
  assert.deepEqual(
    conflicts.map((row) => row.clientFileKey),
    ["0"],
  );
  assert.deepEqual(
    nonConflicts.map((row) => row.clientFileKey),
    ["1"],
  );
});

test("of several documents with one name, the most recently updated is offered", async () => {
  const older = documentRow({
    id: "1",
    title: "nda.pdf",
    updated_at: "2026-02-01T09:00:00.5+00:00",
  });
  const newest = documentRow({
    id: "2",
    updated_at: "2026-03-01T09:00:00.123456+00:00",
  });
  const old = documentRow({ id: "3" });
  const elsewhere = documentRow({
    id: "4",
    folder_id: FOLDER_A,
    updated_at: "2026-04-01T09:00:00+00:00",
  });
  for (const documents of [
    [older, newest, old, elsewhere],
    [elsewhere, old, newest, older],
  ]) {
    // The ids decide the order the documents are read in.
    tables.documents = documents.map((row, index) => ({
      ...row,
      id: `${index}-${String(row.id)}`,
    }));
    const { conflicts, nonConflicts } = await checkNames({
      paths: ["NDA.pdf"],
    });
    assert.deepEqual(conflicts, [
      {
        clientFileKey: "0",
        existingDocumentId: tables.documents.find(
          (row) => row.updated_at === newest.updated_at,
        )!.id,
        existingTitle: "NDA.pdf",
        existingUpdatedAt: newest.updated_at,
        sameNameCount: 3,
        destinationFolderId: null,
      },
    ]);
    assert.deepEqual(nonConflicts, []);
  }
});

test("documents with one name updated at the same moment give one steady answer", async () => {
  tables.documents = [
    documentRow({ id: "b" }),
    documentRow({ id: "c" }),
    documentRow({ id: "a" }),
  ];
  for (let run = 0; run < 2; run += 1) {
    const { conflicts } = await checkNames({ paths: ["NDA.pdf"] });
    assert.equal(conflicts[0]!.existingDocumentId, "c");
    tables.documents.reverse();
  }
});

test("a name used once is reported with its document's last change", async () => {
  tables.documents = [
    documentRow({ id: DOCUMENT, updated_at: "2026-05-01T10:00:00+00:00" }),
  ];
  const { conflicts } = await checkNames({ paths: ["NDA.pdf"] });
  assert.equal(conflicts[0]!.existingUpdatedAt, "2026-05-01T10:00:00+00:00");
  assert.equal(conflicts[0]!.sameNameCount, 1);
});

test("the check finds documents and folders past the first 1,000", async () => {
  const id = (prefix: string, index: number) =>
    `${prefix}-${String(index).padStart(5, "0")}`;
  tables.folders = Array.from({ length: 1_201 }, (_, index) =>
    folderRow({
      id: id("folder", index),
      name: `Folder ${index}`,
      data_room_id: ROOM,
    }),
  );
  tables.documents = Array.from({ length: 2_301 }, (_, index) =>
    documentRow({
      id: id("doc", index),
      title: `File ${index}.pdf`,
      data_room_id: ROOM,
      folder_id: index === 2_300 ? id("folder", 1_200) : null,
    }),
  );
  const { conflicts } = await checkNames({
    paths: ["File 1500.pdf", "Folder 1200/File 2300.pdf"],
    dataRoomId: ROOM,
  });
  assert.deepEqual(
    conflicts.map((row) => row.existingDocumentId),
    [id("doc", 1_500), id("doc", 2_300)],
  );
});

/* ------------------------------------------------------------------------ *
 * Recording an upload
 * ------------------------------------------------------------------------ */

const replace = async (folderId: string | null) => {
  const { replaceWithVersioning } =
    await import("@/modules/document-versioning");
  return replaceWithVersioning({
    workspaceId: WORKSPACE,
    documentId: DOCUMENT,
    uploaded: {
      storagePath: `workspaces/${WORKSPACE}/folders/${folderId ?? "root"}/new.pdf`,
      convertedStoragePath: null,
      conversionStatus: "pending",
      sizeBytes: 12,
      title: "NDA.pdf",
      fileType: "pdf",
      folderId,
      dataRoomId: null,
    },
  });
};

test("a replacement for another folder is refused and changes nothing", async () => {
  tables.documents = [documentRow({ id: DOCUMENT, folder_id: null })];
  await assert.rejects(replace(FOLDER_A), { code: "document_moved" });

  tables.documents = [documentRow({ id: DOCUMENT, folder_id: FOLDER_B })];
  const before = structuredClone(tables.documents);
  await assert.rejects(replace(FOLDER_A), { code: "document_moved" });
  await assert.rejects(replace(null), { code: "document_moved" });

  assert.deepEqual(tables.documents, before);
  assert.deepEqual(tables.document_versions ?? [], []);
  assert.deepEqual(deletedObjects, []);
});

test("a replacement in the document's own folder is saved", async () => {
  tables.documents = [documentRow({ id: DOCUMENT, folder_id: FOLDER_A })];
  await replace(FOLDER_A);
  assert.equal(
    tables.documents[0]!.storage_path,
    `workspaces/${WORKSPACE}/folders/${FOLDER_A}/new.pdf`,
  );
});

const finish = async (options: {
  filename: string;
  folderId?: string | null;
  replaceDocumentId?: string | null;
  purpose?: "upload" | "redaction";
  expectedStoragePath?: string;
}) => {
  const { finishDocumentUpload } =
    await import("@/modules/documents/server/finishUpload");
  const { signSingleUploadIntent } =
    await import("@/server/storage/uploadIntent");
  const storagePath = `workspaces/${WORKSPACE}/folders/${options.folderId ?? "root"}/upload.pdf`;
  const intentToken = signSingleUploadIntent({
    userId: USER,
    workspaceId: WORKSPACE,
    assetKind: "document",
    logicalBucket: "documents",
    storagePath,
    filename: options.filename,
    sizeBytes: PDF.byteLength,
    replaceDocumentId: options.replaceDocumentId ?? null,
    currentDocumentSizeBytes: null,
  });
  const response = await finishDocumentUpload(
    {
      workspaceId: WORKSPACE,
      storagePath,
      intentToken,
      purpose: options.purpose ?? "upload",
      expectedStoragePath: options.expectedStoragePath,
      numPages: 1,
    },
    { runAfterResponse: () => undefined },
  );
  return { ...response, storagePath };
};

for (const purpose of ["redaction", "upload"] as const) {
  test(`a new ${purpose} under a used name is refused and its file removed`, async () => {
    tables.documents = [documentRow({ id: DOCUMENT, title: "NDA copy.pdf" })];
    const result = await finish({
      filename: "nda COPY.pdf",
      purpose,
      expectedStoragePath:
        purpose === "redaction"
          ? String(tables.documents[0]!.storage_path)
          : undefined,
    });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "DOCUMENT_NAME_TAKEN");
    assert.equal(tables.documents.length, 1);
    assert.deepEqual(deletedObjects, [result.storagePath]);
  });
}

test("a redacted copy is saved when the name is free in its folder", async () => {
  tables.folders = [folderRow({ id: FOLDER_A, name: "Contracts" })];
  tables.documents = [
    documentRow({ id: DOCUMENT, title: "NDA copy.pdf", folder_id: FOLDER_A }),
  ];
  const result = await finish({
    filename: "NDA copy.pdf",
    purpose: "redaction",
    expectedStoragePath: String(tables.documents[0]!.storage_path),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(tables.documents.length, 2);
  assert.deepEqual(deletedObjects, []);
});

test("finishing a replacement for another folder keeps the document", async () => {
  tables.folders = [folderRow({ id: FOLDER_A, name: "Contracts" })];
  tables.documents = [documentRow({ id: DOCUMENT })];
  const before = structuredClone(tables.documents);
  const result = await finish({
    filename: "NDA.pdf",
    folderId: FOLDER_A,
    replaceDocumentId: DOCUMENT,
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "REPLACEMENT_MOVED");
  assert.deepEqual(tables.documents, before);
  assert.deepEqual(deletedObjects, [result.storagePath]);
});
