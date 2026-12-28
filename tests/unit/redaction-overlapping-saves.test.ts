import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";
import { NextRequest } from "next/server";

// Saving a redaction over its document. The redacted file is saved only while
// the file it was made from is still the current one, and the document keeps
// the name and folder it has at that moment. The real services run here
// against an in-memory database that answers one conditional update at a time,
// as Postgres does for one row.

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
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
const ROOM = "44444444-4444-4444-8444-444444444444";
const OLD_FOLDER = "55555555-5555-4555-8555-555555555555";
const NEW_FOLDER = "66666666-6666-4666-8666-666666666666";
const pathOf = (file: string, folder = OLD_FOLDER) =>
  `workspaces/${WORKSPACE}/folders/${folder}/${file}`;
const OPENED = pathOf("opened.pdf");

type Row = Record<string, unknown>;
const db = new Map<string, Row[]>();
const objects = new Map<string, Uint8Array>();
const rpcAnswers = new Map<string, unknown>();
/** Whether the database says that the person may edit the document. */
let mayEdit = true;
let nextId = 0;

const rowsOf = (table: string): Row[] => {
  const rows = db.get(table) ?? [];
  db.set(table, rows);
  return rows;
};
const currentDocument = () => rowsOf("documents")[0];

/**
 * replace_document_file_as_editor for one locked row: the right, the file and
 * the name are checked and the row is changed in one step, so of two saves the
 * second sees what the first one left. The SQL itself has its own test in
 * supabase/tests/database/redaction_suggestion_sources.test.sql.
 */
const replaceAsEditor = (args: Row): Row => {
  const row = rowsOf("documents").find(
    ({ id, workspace_id }) =>
      id === args.p_document_id && workspace_id === args.p_workspace_id,
  );
  if (!row) return { ok: false, code: "NOT_FOUND" };
  if (!mayEdit || args.p_user_id !== USER) {
    return { ok: false, code: "FORBIDDEN" };
  }
  if (
    row.storage_path !== args.p_expected_storage_path ||
    (args.p_expected_title !== null && row.title !== args.p_expected_title)
  ) {
    return { ok: false, code: "VERSION_CHANGED" };
  }
  Object.assign(row, {
    title: args.p_title ?? row.title,
    file_type: args.p_file_type,
    storage_path: args.p_storage_path,
    converted_storage_path: args.p_converted_storage_path,
    conversion_status: args.p_conversion_status,
    size_bytes: args.p_size_bytes,
    num_pages: args.p_num_pages,
  });
  return { ok: true, document: { ...row } };
};

const matches = (row: Row, params: URLSearchParams): boolean =>
  [...params].every(([column, filter]) => {
    if (["select", "order", "limit", "on_conflict", "columns"].includes(column))
      return true;
    const value = row[column];
    if (filter.startsWith("eq.")) return String(value) === filter.slice(3);
    if (filter === "is.null") return value === null || value === undefined;
    if (filter.startsWith("neq.")) return String(value) !== filter.slice(4);
    if (filter.startsWith("ilike."))
      return (
        String(value).toLowerCase() ===
        filter.slice(6).replaceAll("\\", "").toLowerCase()
      );
    if (filter.startsWith("lt.")) return String(value) < filter.slice(3);
    throw new Error(`unexpected filter ${column}=${filter}`);
  });

const answer = (request: Request, rows: Row[]): Response => {
  const wantsObject = (request.headers.get("accept") ?? "").includes(
    "vnd.pgrst.object",
  );
  if (!wantsObject) return Response.json(rows);
  if (rows.length === 1) return Response.json(rows[0]);
  return Response.json(
    { code: "PGRST116", message: "not one row", details: "", hint: null },
    { status: 406 },
  );
};

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const name = url.pathname.replace("/rest/v1/", "");
  if (name === "rpc/replace_document_file_as_editor") {
    return Response.json(replaceAsEditor((await request.json()) as Row));
  }
  if (name.startsWith("rpc/")) {
    return Response.json(rpcAnswers.get(name.slice(4)) ?? true);
  }
  const rows = rowsOf(name);
  if (request.method === "GET") {
    return answer(
      request,
      rows
        .filter((row) => matches(row, url.searchParams))
        .map((r) => ({ ...r })),
    );
  }
  const body =
    request.method === "DELETE"
      ? null
      : ((await request.json()) as Row | Row[]);
  if (request.method === "POST") {
    const conflict = url.searchParams.get("on_conflict");
    const added = (Array.isArray(body) ? body : [body as Row]).filter(
      (row) => !conflict || !rows.some((r) => r[conflict] === row[conflict]),
    );
    const inserted = added.map((row) => {
      nextId += 1;
      const stamp = new Date(1_000 * nextId).toISOString();
      return {
        id: `99999999-9999-4999-8999-${String(nextId).padStart(12, "0")}`,
        created_at: stamp,
        replaced_at: stamp,
        claimed_at: new Date().toISOString(),
        ...row,
      };
    });
    rows.push(...inserted);
    return answer(request, inserted);
  }
  const touched = rows.filter((row) => matches(row, url.searchParams));
  if (request.method === "DELETE") {
    db.set(
      name,
      rows.filter((row) => !touched.includes(row)),
    );
  } else {
    for (const row of touched) Object.assign(row, body);
  }
  return answer(
    request,
    touched.map((row) => ({ ...row })),
  );
};

// Replaced before the services load: the "server-only" marker (it throws
// outside a Next build), the cookie-bound session client and file storage.
const nodeRequire = createRequire(import.meta.url);
const replaceModule = (id: string, exports: Record<string, unknown>) => {
  const filename = nodeRequire.resolve(id);
  nodeRequire.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports,
  } as unknown as NodeJS.Module;
};
replaceModule("server-only", {});
const storage = nodeRequire("../../src/server/storage/index.ts") as Record<
  string,
  unknown
>;
replaceModule("../../src/server/storage/index.ts", {
  ...storage,
  headObject: async ({ path }: { path: string }) => {
    const bytes = objects.get(path);
    return bytes
      ? { ok: true, contentLength: bytes.byteLength }
      : { ok: false, status: 404 };
  },
  downloadToBuffer: async ({ path }: { path: string }) => {
    const bytes = objects.get(path);
    return bytes
      ? { ok: true, buffer: Buffer.from(bytes) }
      : { ok: false, status: 404 };
  },
  deleteObject: async ({ path }: { path: string }) => {
    objects.delete(path);
    return { ok: true };
  },
});
const { createSupabaseServiceClient } = nodeRequire(
  "../../src/lib/supabase/serviceClient.ts",
) as { createSupabaseServiceClient: () => { auth: object } };
replaceModule("../../src/lib/supabase/serverClient.ts", {
  createSupabaseServerClient: async () => {
    const client = createSupabaseServiceClient();
    Object.assign(client.auth, {
      getUser: async () => ({ data: { user: { id: USER } }, error: null }),
    });
    return client;
  },
});

const PDF = new TextEncoder().encode("%PDF-1.7\nredacted\n%%EOF\n");

const seed = (options: { plan?: "plus" | "free"; doc?: Row } = {}) => {
  db.clear();
  objects.clear();
  rpcAnswers.clear();
  mayEdit = true;
  rowsOf("documents").push({
    id: DOCUMENT,
    workspace_id: WORKSPACE,
    data_room_id: null,
    folder_id: OLD_FOLDER,
    title: "Contract.pdf",
    file_type: "pdf",
    storage_path: OPENED,
    converted_storage_path: null,
    conversion_status: "completed",
    size_bytes: 100,
    num_pages: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    created_by: USER,
    ...options.doc,
  });
  for (const id of [OLD_FOLDER, NEW_FOLDER]) {
    rowsOf("folders").push({ id, workspace_id: WORKSPACE, data_room_id: null });
  }
  if (options.plan !== "free") {
    rowsOf("workspace_subscriptions").push({
      workspace_id: WORKSPACE,
      plan_id: "plus",
      billing_interval: "month",
      status: "active",
      current_period_started_at: "2026-01-01T00:00:00.000Z",
      current_period_ends_at: "2999-01-01T00:00:00.000Z",
    });
  }
  objects.set(OPENED, PDF);
};
beforeEach(() => seed());

/** The redaction studio's save: a stored PDF, its signed intent, the finish. */
const prepareSave = async (
  file: string,
  options: {
    filename?: string;
    replace?: boolean;
    dataRoomId?: string | null;
  } = {},
) => {
  const { signSingleUploadIntent } =
    await import("@/server/storage/uploadIntent");
  const { DATA_ROOM_STORAGE_BUCKET_NAME, STORAGE_BUCKET_NAME } =
    await import("@/lib/constants");
  const room = options.dataRoomId ?? null;
  const storagePath = room
    ? `workspaces/${WORKSPACE}/data-rooms/${room}/folders/root/${file}`
    : pathOf(file);
  objects.set(storagePath, PDF);
  return {
    workspaceId: WORKSPACE,
    storagePath,
    purpose: "redaction",
    numPages: 1,
    intentToken: signSingleUploadIntent({
      userId: USER,
      workspaceId: WORKSPACE,
      assetKind: room ? "data-room-document" : "document",
      logicalBucket: room ? DATA_ROOM_STORAGE_BUCKET_NAME : STORAGE_BUCKET_NAME,
      storagePath,
      filename: options.filename ?? "Contract.pdf",
      sizeBytes: PDF.byteLength,
      replaceDocumentId: options.replace === false ? null : DOCUMENT,
      currentDocumentSizeBytes: 100,
    }),
  };
};

const finish = async (body: Row) => {
  const { finishDocumentUpload } =
    await import("@/modules/documents/server/finishUpload");
  return finishDocumentUpload(body, { runAfterResponse: () => undefined });
};

const availableVersions = () =>
  rowsOf("document_versions")
    .filter((row) => row.state === "available")
    .map((row) => row.storage_path);

for (const plan of ["plus", "free"] as const) {
  test(`of two redactions made from the same file, one is saved (${plan})`, async () => {
    seed({ plan });
    const saves = await Promise.all([
      prepareSave("first.pdf"),
      prepareSave("second.pdf"),
    ]);
    const answers = await Promise.all(
      saves.map((save) => finish({ ...save, expectedStoragePath: OPENED })),
    );
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
    const winner = answers.findIndex((a) => a.status === 200);
    const refused = answers[1 - winner];
    assert.equal(refused.body.code, "VERSION_CHANGED");
    assert.match(String(refused.body.error), /Reload the page/);
    assert.equal(currentDocument().storage_path, saves[winner].storagePath);
    assert.equal(objects.has(saves[winner].storagePath), true);
    assert.equal(objects.has(saves[1 - winner].storagePath), false);
    // The file both started from is in the history once, or gone on Free.
    assert.deepEqual(availableVersions(), plan === "plus" ? [OPENED] : []);
    assert.equal(objects.has(OPENED), plan === "plus");
  });
}

test("a redaction is not saved over a file that replaced the opened one", async () => {
  const save = await prepareSave("late.pdf");
  currentDocument().storage_path = pathOf("uploaded.pdf");
  const result = await finish({ ...save, expectedStoragePath: OPENED });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "VERSION_CHANGED");
  assert.equal(currentDocument().storage_path, pathOf("uploaded.pdf"));
  assert.deepEqual(rowsOf("document_versions"), []);
});

test("a redaction that does not name its source is not saved over the document", async () => {
  const save = await prepareSave("unnamed.pdf");
  const result = await finish(save);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "REDACTION_SOURCE_REQUIRED");
  assert.match(String(result.body.error), /Reload/);
  assert.equal(currentDocument().storage_path, OPENED);
  assert.equal(objects.has(save.storagePath), false);
});

test("repeating a saved redaction answers with the saved document", async () => {
  const save = {
    ...(await prepareSave("once.pdf")),
    expectedStoragePath: OPENED,
  };
  assert.equal((await finish(save)).status, 200);
  const repeated = await finish(save);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.repeated, true);
  // The same when the first finish stopped before it marked its key.
  db.set("upload_completions", []);
  assert.equal((await finish(save)).status, 200);
  assert.equal(currentDocument().storage_path, save.storagePath);
  assert.deepEqual(availableVersions(), [OPENED]);
});

const prepareCopy = (file: string) =>
  prepareSave(file, { filename: "Contract redacted.pdf", replace: false });

test("a redacted copy of the current file is saved and leaves the original alone", async () => {
  const save = {
    ...(await prepareCopy("copy.pdf")),
    expectedStoragePath: OPENED,
  };
  const result = await finish(save);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(currentDocument().storage_path, OPENED);
  assert.equal(rowsOf("documents")[1].title, "Contract redacted.pdf");
  assert.equal(rowsOf("documents")[1].storage_path, save.storagePath);

  // Repeating it answers with the saved copy, whatever the original has now.
  currentDocument().storage_path = pathOf("redacted-later.pdf");
  const repeated = await finish(save);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.repeated, true);
  assert.equal(rowsOf("documents").length, 2);
});

test("a redacted copy is saved only while its source is the current file", async () => {
  const copy = await prepareCopy("copy.pdf");
  const other = await prepareSave("other.pdf");
  const replaced = await finish({ ...other, expectedStoragePath: OPENED });
  assert.equal(replaced.status, 200);
  // The source is still in the version history, but not current any more.
  assert.deepEqual(availableVersions(), [OPENED]);

  const result = await finish({ ...copy, expectedStoragePath: OPENED });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "VERSION_CHANGED");
  assert.match(String(result.body.error), /Reload the page/);
  assert.equal(rowsOf("documents").length, 1);
  assert.equal(objects.has(copy.storagePath), false);
});

test("a redacted copy that does not name its source is not saved", async () => {
  const copy = await prepareCopy("copy.pdf");
  const result = await finish(copy);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "REDACTION_SOURCE_REQUIRED");
  assert.equal(rowsOf("documents").length, 1);
  assert.equal(objects.has(copy.storagePath), false);
});

test("an ordinary new document needs no source", async () => {
  const save = await prepareCopy("new.pdf");
  const result = await finish({ ...save, purpose: "upload" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(rowsOf("documents").length, 2);
});

test("a redaction keeps the name and folder the document has now", async () => {
  const save = await prepareSave("renamed.pdf");
  Object.assign(currentDocument(), {
    title: "Final contract.pdf",
    folder_id: NEW_FOLDER,
  });
  // The folder it was opened in is gone; the document is not in it any more.
  db.set("folders", [
    { id: NEW_FOLDER, workspace_id: WORKSPACE, data_room_id: null },
  ]);
  const result = await finish({ ...save, expectedStoragePath: OPENED });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(currentDocument().title, "Final contract.pdf");
  assert.equal(currentDocument().folder_id, NEW_FOLDER);
  assert.equal(currentDocument().storage_path, save.storagePath);
});

test("a redacted Office file becomes a PDF under its current name", async () => {
  seed({
    doc: {
      title: "Offer.docx",
      file_type: "docx",
      storage_path: pathOf("offer.docx"),
      converted_storage_path: "workspaces/converted.pdf",
    },
  });
  const save = await prepareSave("offer.pdf", { filename: "Offer.pdf" });
  currentDocument().title = "Second offer.docx";
  const result = await finish({
    ...save,
    expectedStoragePath: pathOf("offer.docx"),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(currentDocument().title, "Second offer.pdf");
  assert.equal(currentDocument().file_type, "pdf");
  assert.equal(currentDocument().converted_storage_path, null);
});

test("in a data room, a redaction is saved in its room or refused the same way", async () => {
  const opened = `workspaces/${WORKSPACE}/data-rooms/${ROOM}/folders/root/a.pdf`;
  seed({
    doc: { data_room_id: ROOM, folder_id: null, storage_path: opened },
  });
  rowsOf("data_rooms").push({ id: ROOM, workspace_id: WORKSPACE });
  const first = await prepareSave("b.pdf", { dataRoomId: ROOM });
  const second = await prepareSave("c.pdf", { dataRoomId: ROOM });
  const saved = await finish({ ...first, expectedStoragePath: opened });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const late = await finish({ ...second, expectedStoragePath: opened });
  assert.equal(late.status, 409);
  assert.equal(currentDocument().storage_path, first.storagePath);
  assert.equal(currentDocument().data_room_id, ROOM);
});

test("an ordinary upload still replaces the current file and names it", async () => {
  const save = await prepareSave("new.pdf", { filename: "New name.pdf" });
  const result = await finish({ ...save, purpose: "upload" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(currentDocument().title, "New name.pdf");
  assert.equal(currentDocument().storage_path, save.storagePath);
});

// ---------------------------------------------------------------------------
// Suggested redactions
// ---------------------------------------------------------------------------

/** Applies one approved suggestion; `meanwhile` runs while it is stored. */
const applySuggestion = async (meanwhile: () => unknown) => {
  const { applyRedactionSuggestions } =
    await import("@/modules/documents/server/redactionSuggestions");
  const { computeVersionRef } =
    await import("@/modules/documents/server/versionRef");
  const set = "77777777-7777-4777-8777-777777777777";
  rpcAnswers.set("claim_redaction_suggestion_apply", {
    ok: true,
    applyToken: "88888888-8888-4888-8888-888888888888",
    documentId: DOCUMENT,
    dataRoomId: null,
    folderId: OLD_FOLDER,
    storagePath: OPENED,
    regions: [
      { suggestionId: set, pageIndex: 0, left: 1, top: 1, width: 9, height: 9 },
    ],
  });
  const deps = {
    hasPermission: async () => true,
    download: async () => ({ ok: true, buffer: Buffer.from(PDF) }),
    redact: async () => ({
      ok: true,
      pdfBytes: PDF.slice().buffer,
      pageCount: 1,
      warningCodes: [],
      overRedactions: [],
    }),
    provider: {
      capabilities: new Set(["page_text", "page_images"]),
      pageImages: async () => ({
        ok: true,
        pages: [{ pageIndex: 0, failure: null, leftOutImages: 0, images: [] }],
      }),
      pageText: async () => ({
        ok: true,
        pages: [],
        regions: [
          {
            index: 0,
            failure: null,
            glyphCount: 0,
            hiddenGlyphCount: 0,
            text: "",
          },
        ],
      }),
    },
    put: async ({ path }: { path: string }) => {
      objects.set(path, PDF);
      await meanwhile();
      return { ok: true };
    },
    isReferenced: async () => false,
    remove: async ({ keys }: { keys: Array<{ path: string }> }) => {
      for (const { path } of keys) objects.delete(path);
      return { ok: true };
    },
  } as unknown as Parameters<typeof applyRedactionSuggestions>[2];
  return applyRedactionSuggestions(
    {
      userId: USER,
      workspaceId: WORKSPACE,
      actor: { type: "member", userId: USER },
    },
    {
      setId: set,
      versionRef: computeVersionRef({
        workspaceId: WORKSPACE,
        documentId: DOCUMENT,
        storagePath: OPENED,
      }),
    },
    deps,
  );
};

test("a manual redaction is refused after suggestions were applied", async () => {
  const save = await prepareSave("manual.pdf");
  const applied = await applySuggestion(() => undefined);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const current = currentDocument().storage_path;
  const result = await finish({ ...save, expectedStoragePath: OPENED });
  assert.equal(result.body.code, "VERSION_CHANGED");
  assert.equal(currentDocument().storage_path, current);
});

test("suggestions are refused after a manual redaction was saved", async () => {
  const save = await prepareSave("manual.pdf");
  const applied = await applySuggestion(async () => {
    const saved = await finish({ ...save, expectedStoragePath: OPENED });
    assert.equal(saved.status, 200);
  });
  assert.equal(applied.ok, false);
  assert.equal(!applied.ok && applied.code, "VERSION_CHANGED");
  assert.equal(currentDocument().storage_path, save.storagePath);
});

test("applying suggestions keeps the name and folder the document has now", async () => {
  const applied = await applySuggestion(() =>
    Object.assign(currentDocument(), {
      title: "Final contract.pdf",
      folder_id: NEW_FOLDER,
    }),
  );
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.notEqual(currentDocument().storage_path, OPENED);
  assert.equal(currentDocument().title, "Final contract.pdf");
  assert.equal(currentDocument().folder_id, NEW_FOLDER);
});

test("an editor who loses the right while suggestions are applied saves nothing", async () => {
  const applied = await applySuggestion(() => {
    mayEdit = false;
  });
  assert.equal(!applied.ok && applied.status, 403, JSON.stringify(applied));
  assert.equal(!applied.ok && applied.code, "FORBIDDEN");
  assert.equal(currentDocument().storage_path, OPENED);
  assert.deepEqual([...objects.keys()], [OPENED], "the new file is removed");
  assert.deepEqual(rowsOf("document_versions"), []);
});

test("an editor who loses the right before a manual redaction is saved saves nothing", async () => {
  const save = await prepareSave("late.pdf");
  mayEdit = false;
  const result = await finish({ ...save, expectedStoragePath: OPENED });
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.equal(result.body.code, "FORBIDDEN");
  assert.equal(currentDocument().storage_path, OPENED);
  assert.deepEqual([...objects.keys()], [OPENED], "the uploaded file is gone");
  assert.deepEqual(availableVersions(), []);
});

// ---------------------------------------------------------------------------
// The browser path (UPLOAD_FINISH_MODE=client)
// ---------------------------------------------------------------------------

const replaceThroughRoute = async (body: Row): Promise<Response> => {
  const { POST } = await import("@/app/api/documents/versioning/replace/route");
  return POST(
    new NextRequest("http://localhost:3000/api/documents/versioning/replace", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
};

const routeBody = (storagePath: string, extra: Row = {}): Row => {
  objects.set(storagePath, PDF);
  return {
    workspaceId: WORKSPACE,
    documentId: DOCUMENT,
    uploaded: {
      storagePath,
      conversionStatus: "completed",
      sizeBytes: PDF.byteLength,
      numPages: 1,
      title: "Contract.pdf",
      fileType: "pdf",
      folderId: OLD_FOLDER,
      dataRoomId: null,
    },
    idempotencyKey: "redaction-save",
    reason: "redaction",
    ...extra,
  };
};

test("the replace route saves one of two redactions of the same file", async () => {
  currentDocument().title = "Renamed.pdf";
  currentDocument().folder_id = NEW_FOLDER;
  const paths = [pathOf("one.pdf"), pathOf("two.pdf")];
  const answers = await Promise.all(
    paths.map((path) =>
      replaceThroughRoute(routeBody(path, { expectedStoragePath: OPENED })),
    ),
  );
  const statuses = answers.map((a) => a.status);
  assert.deepEqual([...statuses].sort(), [200, 409]);
  const refused = await answers[statuses.indexOf(409)].json();
  assert.equal(refused.code, "VERSION_CHANGED");
  assert.equal(currentDocument().storage_path, paths[statuses.indexOf(200)]);
  assert.equal(currentDocument().title, "Renamed.pdf");
  assert.equal(currentDocument().folder_id, NEW_FOLDER);
});

test("the replace route refuses a redaction without its source", async () => {
  const response = await replaceThroughRoute(routeBody(pathOf("one.pdf")));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "REDACTION_SOURCE_REQUIRED");
  assert.equal(currentDocument().storage_path, OPENED);
});

test("the replace route answers a repeated save as saved", async () => {
  const body = routeBody(pathOf("one.pdf"), { expectedStoragePath: OPENED });
  assert.equal((await replaceThroughRoute(body)).status, 200);
  assert.equal((await replaceThroughRoute(body)).status, 200);
  assert.equal(currentDocument().storage_path, pathOf("one.pdf"));
  assert.deepEqual(availableVersions(), [OPENED]);
});

// ---------------------------------------------------------------------------
// Making the redacted PDF
// ---------------------------------------------------------------------------

const AREA = { pageIndex: 0, left: 1, top: 1, width: 9, height: 9 };

const redact = async (openedSource: {
  storagePath: string;
  convertedStoragePath: string | null;
}) => {
  const { runDocumentRedaction } =
    await import("@/modules/documents/server/redaction");
  const { createOperationDeadline } =
    await import("@/server/operationDeadline");
  const redactedPaths: string[] = [];
  const outcome = await runDocumentRedaction(
    {
      supabase: createSupabaseServiceClient() as unknown as Parameters<
        typeof runDocumentRedaction
      >[0]["supabase"],
      workspaceId: WORKSPACE,
      documentId: DOCUMENT,
      redactions: [AREA],
      openedSource,
      deadline: createOperationDeadline(10_000),
      canEdit: async () => true,
    },
    {
      download: (async ({ path }: { path: string }) => {
        redactedPaths.push(path);
        return { ok: true, buffer: Buffer.from(PDF) };
      }) as never,
      redact: (async () => ({
        ok: true,
        pdfBytes: new ArrayBuffer(8),
        pageCount: 1,
        warningCodes: [],
        overRedactions: [],
      })) as never,
    },
  );
  return { outcome, redactedPaths };
};

test("the regions are applied only to the file they were marked on", async () => {
  const opened = { storagePath: OPENED, convertedStoragePath: null };
  const same = await redact(opened);
  assert.equal(same.outcome.ok, true);
  assert.deepEqual(same.redactedPaths, [OPENED]);

  currentDocument().storage_path = pathOf("other.pdf");
  const changed = await redact(opened);
  assert.deepEqual(changed.redactedPaths, []);
  assert.ok(!changed.outcome.ok && changed.outcome.kind === "refused");
  assert.equal(changed.outcome.status, 409);
  assert.equal(changed.outcome.code, "VERSION_CHANGED");
});

test("for a converted file, that is the converted PDF", async () => {
  const storagePath = pathOf("offer.docx");
  seed({
    doc: {
      file_type: "docx",
      storage_path: storagePath,
      converted_storage_path: "converted/1.pdf",
    },
  });
  const opened = { storagePath, convertedStoragePath: "converted/1.pdf" };
  assert.deepEqual((await redact(opened)).redactedPaths, ["converted/1.pdf"]);

  currentDocument().converted_storage_path = "converted/2.pdf";
  const reconverted = await redact(opened);
  assert.deepEqual(reconverted.redactedPaths, []);
  assert.equal(reconverted.outcome.ok, false);
});

test("the redaction route refuses regions without the file they belong to", async () => {
  const { POST } = await import("@/app/api/documents/redaction/route");
  const response = await POST(
    new NextRequest("http://localhost:3000/api/documents/redaction", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: WORKSPACE,
        documentId: DOCUMENT,
        redactions: [AREA],
      }),
    }),
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "REDACTION_SOURCE_REQUIRED");
});

test("the plan decides whether a replaced file is kept", async () => {
  const { getWorkspaceVersionPolicy } =
    await import("@/modules/document-versioning");
  assert.deepEqual(await getWorkspaceVersionPolicy(WORKSPACE), {
    workspaceIsFree: false,
    keepsPreviousVersion: true,
  });
  const free = { workspaceIsFree: true, keepsPreviousVersion: false };
  // A paid plan that has ended counts as Free.
  rowsOf("workspace_subscriptions")[0].current_period_ends_at =
    "2026-01-02T00:00:00.000Z";
  assert.deepEqual(await getWorkspaceVersionPolicy(WORKSPACE), free);
  seed({ plan: "free" });
  assert.deepEqual(await getWorkspaceVersionPolicy(WORKSPACE), free);
});
