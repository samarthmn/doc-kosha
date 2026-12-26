import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// The two document services around their database functions: what is refused
// before the database is asked, how its answers come out, and that an answer
// that could not be read is an error and never a "no".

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
});
const nodeRequire = createRequire(import.meta.url);
const serverOnlyPath = nodeRequire.resolve("server-only");
nodeRequire.cache[serverOnlyPath] = {
  id: serverOnlyPath,
  filename: serverOnlyPath,
  loaded: true,
  exports: {},
} as unknown as NodeJS.Module;

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const DOCUMENT = "33333333-3333-4333-8333-333333333333";
const ROOM = "44444444-4444-4444-8444-444444444444";
const CALLER = {
  workspaceId: WORKSPACE,
  userId: USER,
  actor: { type: "agent" as const, ref: "grant:abc", name: "Assistant" },
};

const calls: { name: string; body: Record<string, unknown> }[] = [];
let answer: { status: number; body: unknown } = { status: 200, body: null };
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  calls.push({
    name: new URL(request.url).pathname.split("/").at(-1) ?? "",
    body: (await request.json()) as Record<string, unknown>,
  });
  return Response.json(answer.body, { status: answer.status });
};
test.beforeEach((t) => {
  calls.length = 0;
  (t as unknown as { mock: typeof test.mock }).mock?.method(
    console,
    "error",
    () => undefined,
  );
});

const versionRef = async () =>
  (await import("@/modules/documents/server/versionRef")).computeVersionRef({
    workspaceId: WORKSPACE,
    documentId: DOCUMENT,
    storagePath: "workspaces/a.pdf",
  });

const organize = async (more: Record<string, unknown>) => {
  const { organizeDocument } =
    await import("@/modules/documents/server/organize");
  return organizeDocument(CALLER, {
    documentId: DOCUMENT,
    versionRef: await versionRef(),
    expectedTitle: " scan.pdf",
    expectedFolderId: null,
    ...more,
  } as Parameters<typeof organizeDocument>[1]);
};

test("a line that cannot be right is refused before the database is asked", async () => {
  const code = async (more: Record<string, unknown>) => {
    const result = await organize(more);
    return result.ok ? "ok" : result.code;
  };
  assert.equal(await code({}), "INVALID_INPUT");
  assert.equal(await code({ title: "" }), "INVALID_NAME");
  assert.equal(await code({ title: "../x" }), "INVALID_NAME");
  assert.equal(await code({ title: "a".repeat(201) }), "INVALID_NAME");
  assert.equal(await code({ folder: {} }), "INVALID_INPUT");
  assert.equal(
    await code({ folder: { folderId: null, newPath: ["A"] } }),
    "INVALID_INPUT",
  );
  assert.equal(await code({ folder: { newPath: [] } }), "INVALID_INPUT");
  assert.equal(
    await code({ folder: { newPath: Array(11).fill("A") } }),
    "INVALID_INPUT",
  );
  assert.equal(
    await code({ folder: { newPath: ["A", "b/c"] } }),
    "INVALID_NAME",
  );
  assert.equal(
    await code({ title: "A", versionRef: "latest" }),
    "INVALID_INPUT",
  );
  assert.equal(calls.length, 0);
});

test("a name alone keeps the folder, and the top level is a folder too", async () => {
  answer = {
    status: 200,
    body: { ok: false, code: "NAME_CHANGED", message: "Renamed since." },
  };
  const refused = await organize({ title: "Lease" });
  assert.equal(!refused.ok && refused.code, "NAME_CHANGED");
  assert.equal(calls[0].body.p_change_folder, false);
  assert.equal(calls[0].body.p_expected_title, " scan.pdf", "as it was shown");
  await organize({ folder: { folderId: null } });
  assert.equal(calls[1].body.p_change_folder, true);
  assert.equal(calls[1].body.p_title, null);
  assert.deepEqual(calls[1].body.p_actor, {
    type: "agent",
    ref: "grant:abc",
    name: "Assistant",
  });
});

test("a database that fails, or answers something else, is an error", async () => {
  for (const broken of [
    { status: 500, body: { message: "down" } },
    { status: 200, body: { ok: true } },
    { status: 200, body: null },
  ]) {
    answer = broken;
    const result = await organize({ title: "Lease" });
    assert.equal(!result.ok && result.status, 500);
    const { listScopeDocuments } =
      await import("@/modules/documents/server/scopeList");
    const list = await listScopeDocuments(CALLER, {
      scope: { kind: "library" },
    });
    assert.equal(!list.ok && list.status, 500);
  }
});

const row = (more: Record<string, unknown>) => ({
  documentId: DOCUMENT,
  title: "a",
  fileType: "pdf",
  sizeBytes: 10,
  dataRoomId: ROOM,
  folderId: null,
  folderPath: [],
  numPages: 3,
  hasFile: true,
  hasConvertedFile: false,
  ...more,
});

test("each listed file says whether it can be read, and why not", async () => {
  const { listScopeDocuments } =
    await import("@/modules/documents/server/scopeList");
  const ref = await versionRef();
  const files = [
    row({}),
    row({ fileType: ".PNG", numPages: null }),
    row({ fileType: "docx" }),
    row({ fileType: "docx", hasConvertedFile: true }),
    row({ fileType: "mp4" }),
    row({ hasFile: false }),
    row({ sizeBytes: 100 * 1024 * 1024 }),
    row({ sizeBytes: 100 * 1024 * 1024 + 1 }),
  ].map((file) => ({ ...file, versionRef: ref }));
  answer = {
    status: 200,
    body: {
      ok: true,
      dataRoomId: ROOM,
      name: "Room",
      items: files,
      lastId: DOCUMENT,
      more: true,
    },
  };
  const room = { kind: "data_room" as const, dataRoomId: ROOM };
  const first = await listScopeDocuments(CALLER, { scope: room });
  assert.ok(first.ok);
  assert.deepEqual(
    first.page.items.map(({ reason, pageCount }) => [reason, pageCount]),
    [
      [null, 3],
      [null, 1],
      ["not_converted", 3],
      [null, 3],
      ["type_not_read", null],
      ["file_missing", 3],
      [null, 3],
      ["too_large", 3],
    ],
  );

  // The cursor goes on behind the last file, and fits this list only.
  const cursor = first.page.nextCursor;
  assert.ok(cursor);
  await listScopeDocuments(CALLER, { scope: room, cursor });
  assert.equal(calls.at(-1)?.body.p_after_id, DOCUMENT);
  const asked = calls.length;
  for (const wrong of [
    { scope: { kind: "library" as const }, cursor },
    { scope: room, cursor: "nonsense" },
    { scope: room, limit: 501 },
    {
      scope: {
        kind: "documents" as const,
        documentIds: Array<string>(201).fill(DOCUMENT),
      },
    },
  ]) {
    const refused = await listScopeDocuments(CALLER, wrong);
    assert.equal(!refused.ok && refused.status, 400);
  }
  assert.equal(calls.length, asked);
});

test("a right that cannot be read is neither a yes nor a lasting no", async () => {
  const { callerHasPermission, readCallerPermission } =
    await import("@/server/serviceCaller");
  // The workspace's own documents ask the database once.
  const library = { kind: "workspace_documents.read" as const };
  answer = { status: 400, body: { message: "not now" } };
  assert.equal(await readCallerPermission(CALLER, library), null);
  assert.equal(await callerHasPermission(CALLER, library), false);
  answer = { status: 200, body: false };
  assert.equal(await readCallerPermission(CALLER, library), false);
  answer = { status: 200, body: true };
  assert.equal(await readCallerPermission(CALLER, library), true);
  assert.equal(
    await readCallerPermission(CALLER, {
      kind: "data_room.read",
      roomId: "no id",
    }),
    false,
  );
});
