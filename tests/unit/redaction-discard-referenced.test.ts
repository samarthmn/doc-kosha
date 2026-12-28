import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// Pre-AI (DK-82), item 21: when saving a redacted file fails, the new file is
// deleted only when nothing uses it. A file that a document or an archived
// version still names, or one whose use cannot be checked, is kept.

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

// The "server-only" marker throws outside a Next server build.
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
const SET = "44444444-4444-4444-8444-444444444444";
const TOKEN = "55555555-5555-4555-8555-555555555555";
const SUGGESTION = "66666666-6666-4666-8666-666666666666";
const BEFORE = `workspaces/${WORKSPACE}/folders/root/before.pdf`;
const THIRD = `workspaces/${WORKSPACE}/folders/root/third.pdf`;

type Outcome = { status: number; removed: string[]; stored: string };

/** Applies an approved region; the save throws once `current` is in place. */
const applyWithFailedSave = async (options: {
  currentAfterwards: string;
  isReferenced: () => Promise<boolean>;
}): Promise<Outcome> => {
  const { applyRedactionSuggestions } =
    await import("@/modules/documents/server/redactionSuggestions");
  const { computeVersionRef } =
    await import("@/modules/documents/server/versionRef");
  type Deps = NonNullable<Parameters<typeof applyRedactionSuggestions>[2]>;

  let current = BEFORE;
  let stored = "";
  const removed: string[] = [];
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({
      data: {
        id: DOCUMENT,
        workspace_id: WORKSPACE,
        data_room_id: null,
        folder_id: null,
        title: "contract.pdf",
        file_type: "pdf",
        storage_path: current,
        converted_storage_path: null,
        conversion_status: "completed",
        num_pages: 1,
      },
      error: null,
    }),
  };
  const client = {
    from: () => query,
    rpc: async (name: string) => ({
      data:
        name === "claim_redaction_suggestion_apply"
          ? {
              ok: true,
              applyToken: TOKEN,
              documentId: DOCUMENT,
              dataRoomId: null,
              folderId: null,
              storagePath: BEFORE,
              regions: [
                {
                  suggestionId: SUGGESTION,
                  pageIndex: 0,
                  left: 10,
                  top: 10,
                  width: 20,
                  height: 5,
                },
              ],
            }
          : { ok: true },
      error: null,
    }),
  };
  const deps = {
    createServiceClient: () => client,
    hasPermission: async () => true,
    download: async () => ({ ok: true, buffer: Uint8Array.of(1, 2, 3) }),
    redact: async () => ({
      ok: true,
      pdfBytes: new ArrayBuffer(8),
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
        regions: [{ index: 0, failure: null, glyphCount: 0, text: "" }],
      }),
    },
    put: async (object: { path: string }) => {
      stored = object.path;
      return { ok: true };
    },
    replace: async () => {
      current = options.currentAfterwards;
      throw new Error("the save failed part-way");
    },
    isReferenced: options.isReferenced,
    remove: async (request: { keys: Array<{ path: string }> }) => {
      removed.push(...request.keys.map((key) => key.path));
      return { ok: true };
    },
  } as unknown as Deps;

  const result = await applyRedactionSuggestions(
    {
      workspaceId: WORKSPACE,
      userId: USER,
      actor: { type: "member", userId: USER },
    } as Parameters<typeof applyRedactionSuggestions>[0],
    {
      setId: SET,
      versionRef: computeVersionRef({
        workspaceId: WORKSPACE,
        documentId: DOCUMENT,
        storagePath: BEFORE,
      }),
    },
    deps,
  );
  assert.equal(result.ok, false, "a failed save is reported");
  assert.notEqual(stored, "", "the redacted file was stored before the save");
  return { status: result.ok ? 200 : result.status, removed, stored };
};

test("a failed save deletes the new redacted file when nothing uses it", async () => {
  const outcome = await applyWithFailedSave({
    currentAfterwards: BEFORE,
    isReferenced: async () => false,
  });
  assert.equal(outcome.status, 500);
  assert.deepEqual(outcome.removed, [outcome.stored]);
});

test("a failed save keeps the redacted file that a document or version uses", async () => {
  const outcome = await applyWithFailedSave({
    currentAfterwards: BEFORE,
    isReferenced: async () => true,
  });
  assert.deepEqual(outcome.removed, []);
});

test("a failed save keeps the redacted file when its use cannot be checked", async () => {
  const outcome = await applyWithFailedSave({
    currentAfterwards: BEFORE,
    isReferenced: async () => {
      throw new Error("the lookup failed");
    },
  });
  assert.deepEqual(outcome.removed, []);
});

test("a failed save keeps the redacted file once another change replaced the document", async () => {
  const outcome = await applyWithFailedSave({
    currentAfterwards: THIRD,
    isReferenced: async () => false,
  });
  assert.deepEqual(outcome.removed, []);
});
