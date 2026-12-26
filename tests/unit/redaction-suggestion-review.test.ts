import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// Storing and applying suggestions: every page must exist, only the server can
// say that suggestions come from AI, and a whole picture goes only after the
// reviewer confirmed it.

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
const SET = "44444444-4444-4444-8444-444444444444";
const TOKEN = "55555555-5555-4555-8555-555555555555";
const PATH = "workspaces/a.pdf";
const CALLER = {
  workspaceId: WORKSPACE,
  userId: USER,
  actor: { type: "member" as const, userId: USER },
};
const AREA = { left: 10, top: 10, width: 20, height: 5 };

type Rpc = { name: string; args: Record<string, unknown> };

const setUp = async () => {
  const service =
    await import("@/modules/documents/server/redactionSuggestions");
  const { computeVersionRef } =
    await import("@/modules/documents/server/versionRef");
  const versionRef = computeVersionRef({
    workspaceId: WORKSPACE,
    documentId: DOCUMENT,
    storagePath: PATH,
  });
  const world = {
    calls: [] as Rpc[],
    pageCount: { ok: true, pageCount: 3 } as Record<string, unknown>,
    storeAnswer: { ok: false, code: "INVALID_INPUT" } as unknown,
    pictures: [] as { percent: typeof AREA }[],
    page: {} as Record<string, unknown>,
    warnings: {
      warningCodes: [] as string[],
      overRedactions: [] as { pageIndex: number; kind: string }[],
    },
    saved: 0,
    stored: 0,
  };
  const query = {
    select: () => query,
    eq: () => query,
    contains: () => query,
    limit: async () => ({ data: [], error: null }),
    maybeSingle: async () => ({
      data: {
        id: DOCUMENT,
        workspace_id: WORKSPACE,
        data_room_id: null,
        folder_id: null,
        title: "offer.pdf",
        file_type: "pdf",
        storage_path: PATH,
        converted_storage_path: null,
        conversion_status: "completed",
        num_pages: 3,
      },
      error: null,
    }),
  };
  const deps = {
    createServiceClient: () => ({
      from: () => query,
      rpc: async (name: string, args: Record<string, unknown>) => {
        world.calls.push({ name, args });
        if (name === "store_redaction_suggestions") {
          return { data: world.storeAnswer, error: null };
        }
        if (name === "claim_redaction_suggestion_apply") {
          return {
            data: {
              ok: true,
              applyToken: TOKEN,
              documentId: DOCUMENT,
              dataRoomId: null,
              folderId: null,
              storagePath: PATH,
              regions: [{ suggestionId: SET, pageIndex: 1, ...AREA }],
            },
            error: null,
          };
        }
        return { data: { ok: true }, error: null };
      },
    }),
    hasPermission: async () => true,
    download: async () => ({ ok: true, buffer: Buffer.from("%PDF-") }),
    redact: async () => ({
      ok: true,
      pdfBytes: new ArrayBuffer(8),
      pageCount: 3,
      ...world.warnings,
    }),
    provider: {
      capabilities: new Set(["page_text", "page_images"]),
      pageCount: async () => world.pageCount,
      pageImages: async () => ({
        ok: true,
        pages: [
          {
            pageIndex: 1,
            failure: null,
            reason: null,
            leftOutImages: 0,
            images: world.pictures,
            ...world.page,
          },
        ],
      }),
      pageText: async () => ({
        ok: true,
        pages: [],
        regions: [{ index: 0, failure: null, glyphCount: 0, text: "" }],
      }),
    },
    put: async () => {
      world.stored += 1;
      return { ok: true };
    },
    replace: async () => {
      world.saved += 1;
      return { previousStoragePath: PATH };
    },
    isReferenced: async () => true,
    remove: async () => ({ ok: true }),
  };
  type Deps = NonNullable<
    Parameters<typeof service.applyRedactionSuggestions>[2]
  >;
  return {
    world,
    versionRef,
    submit: (more: object = {}) =>
      service.submitRedactionSuggestions(
        CALLER,
        {
          documentId: DOCUMENT,
          versionRef,
          source: "ai",
          suggestions: [{ pageIndex: 0, region: AREA, label: "Name" }],
          ...more,
        },
        deps as unknown as Deps,
      ),
    apply: (more: object = {}) =>
      service.applyRedactionSuggestions(
        CALLER,
        { setId: SET, versionRef, ...more },
        deps as unknown as Deps,
      ),
  };
};

test("the pages are counted in the file, and a page past the end is refused", async () => {
  const { world, submit } = await setUp();
  world.storeAnswer = { ok: false, code: "PAGE_OUT_OF_RANGE" };
  const refused = await submit({ uncheckedPages: [5] });
  assert.equal(!refused.ok && refused.status, 400);
  assert.equal(!refused.ok && refused.code, "PAGE_OUT_OF_RANGE");
  const stored = world.calls.find(
    ({ name }) => name === "store_redaction_suggestions",
  );
  assert.equal(stored?.args.p_page_count, 3, "as the engine counted them");
  assert.equal(stored?.args.p_source, "ai");
  assert.deepEqual(stored?.args.p_unchecked_pages, [5]);
});

test("pages that cannot be counted now give a reason to try again", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { world, submit } = await setUp();
  world.pageCount = {
    ok: false,
    code: "queue_busy",
    message: "busy",
    operation: "page_count",
    retryable: true,
  };
  world.storeAnswer = { ok: false, code: "PAGE_COUNT_UNKNOWN" };
  const answer = await submit();
  assert.equal(answer.ok, false);
  assert.equal(world.calls.at(-1)?.args.p_page_count, null);
  // A lasting refusal of the database comes first.
  world.storeAnswer = { ok: false, code: "VERSION_CHANGED" };
  const changed = await submit();
  assert.equal(!changed.ok && changed.code, "VERSION_CHANGED");
});

test("an empty list needs pages that were not checked", async () => {
  const { world, submit } = await setUp();
  assert.equal((await submit({ suggestions: [] })).ok, false);
  assert.equal(world.calls.length, 0);
  await submit({ suggestions: [], uncheckedPages: [0, 1, 2] });
  assert.equal(world.calls.length, 1);
});

test("an area on a picture saves nothing before the confirmation", async () => {
  const { world, apply } = await setUp();
  world.pictures = [{ percent: { left: 25, top: 12, width: 50, height: 40 } }];
  const asked = await apply();
  assert.ok(!asked.ok);
  assert.equal(asked.status, 409);
  assert.equal(asked.code, "PICTURE_WILL_BE_REMOVED");
  assert.deepEqual("pages" in asked ? asked.pages : null, [1]);
  assert.match(asked.message, /page 2/);
  assert.deepEqual([world.stored, world.saved], [0, 0]);
  // The general question is another one.
  const other = await apply({ acceptWarnings: true });
  assert.equal(!other.ok && other.code, "PICTURE_WILL_BE_REMOVED");
  assert.equal(world.saved, 0);
  assert.equal((await apply({ confirmPictures: true })).ok, true);
  assert.equal(world.saved, 1);
});

test("a picture beside the area needs no question, a page that cannot tell does", async () => {
  const { world, apply } = await setUp();
  world.pictures = [{ percent: { left: 31, top: 10, width: 50, height: 5 } }];
  assert.equal((await apply()).ok, true, "the picture stands beside it");
  for (const page of [
    { failure: { kind: "too_large" }, reason: "too_complex" },
    { leftOutImages: 1 },
    { pageIndex: 7 },
  ]) {
    const next = await setUp();
    next.world.page = page;
    const answer = await next.apply();
    assert.equal(!answer.ok && answer.code, "PICTURE_WILL_BE_REMOVED");
    assert.equal(next.world.saved, 0);
  }
});

test("a picture that only the engine's own warning names is asked about too", async () => {
  const { world, apply } = await setUp();
  world.warnings = {
    warningCodes: ["over_redaction"],
    overRedactions: [{ pageIndex: 1, kind: "image_xobject" }],
  };
  const asked = await apply({ acceptWarnings: true });
  assert.equal(!asked.ok && asked.code, "PICTURE_WILL_BE_REMOVED");
  assert.equal((await apply({ confirmPictures: true })).ok, true);
  // Any other warning keeps its own question.
  world.warnings.overRedactions.push({ pageIndex: 0, kind: "unknown" });
  const warned = await apply({ confirmPictures: true });
  assert.equal(!warned.ok && warned.code, "REDACTION_WARNING");
  assert.equal(world.saved, 1);
});

test("a browser cannot say that its suggestions come from AI", async () => {
  const { readFileSync } = await import("node:fs");
  const route = readFileSync(
    "src/app/api/documents/redaction/suggestions/route.ts",
    "utf8",
  );
  assert.doesNotMatch(route, /source:\s*"ai"/);
  assert.match(route, /source:\s*"synthetic"/);
});
