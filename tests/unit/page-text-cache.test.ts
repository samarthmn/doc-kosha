import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// Page text that is read once and kept. Every call checks who asks and which
// version is current, also when the text is in memory; only finished text is
// kept; and an answer never holds more than the caller can take.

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
  BACKGROUND_JOBS: "on",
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
const CALLER = {
  workspaceId: WORKSPACE,
  userId: USER,
  actor: { type: "member" as const, userId: USER },
};

type EngineAnswer = { ok: false; code: string } | { ok: true };
type StoredRow = { kind: string; versionRef: string; payload: unknown };

const setUp = async (options: { pages?: number; fileType?: string } = {}) => {
  const { getPageTextCached } =
    await import("@/modules/documents/server/derivedContent");
  const { RecentItems } =
    await import("@/modules/documents/server/recentItems");
  type Deps = NonNullable<Parameters<typeof getPageTextCached>[3]>;
  type Recent = NonNullable<Deps["recentTexts"]>;
  const pageCount = options.pages ?? 2;

  const world = {
    allowed: true as boolean | null,
    storagePath: "workspaces/a.pdf",
    deleting: false,
    download: { ok: true } as { ok: true } | { ok: false; status: number },
    engine: { ok: true } as EngineAnswer,
    badPages: new Set<number>(),
    textOf: (pageIndex: number) => `page ${pageIndex}`,
    rows: [] as StoredRow[],
    reads: 0,
    downloads: 0,
  };
  const query = (table: string) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      contains: () => chain,
      limit: async () => ({
        data: world.deleting ? [{ claim_token: "x" }] : [],
        error: null,
      }),
      maybeSingle: async () => ({
        data:
          table === "documents"
            ? {
                id: DOCUMENT,
                workspace_id: WORKSPACE,
                data_room_id: null,
                file_type: options.fileType ?? "pdf",
                storage_path: world.storagePath,
                converted_storage_path: null,
                conversion_status: "completed",
              }
            : null,
        error: null,
      }),
    };
    return chain;
  };
  const enginePage = (pageIndex: number) => ({
    pageIndex,
    page: { box: { left: 0, bottom: 0, width: 200, height: 200 }, rotation: 0 },
    failure: null,
    text: world.textOf(pageIndex),
    hasVisibleText: true,
    imageOnly: false,
    needsRecognition: false,
    reason: null,
    hasCommentText: false,
    empty: false,
    leftOut: {
      invisible: 0,
      clipped: 0,
      covered: 0,
      outsidePage: 0,
      unmapped: 0,
    },
  });
  const deps = {
    createServiceClient: () => ({ from: query }),
    hasPermission: async () => world.allowed,
    recentFiles: null,
    recentTexts: new RecentItems(32 * 1024 * 1024, 60_000) as unknown as Recent,
    downloadBounded: async () => {
      world.downloads += 1;
      return world.download.ok
        ? { ok: true, buffer: Buffer.from("%PDF-") }
        : world.download;
    },
    createDerivedClient: () => ({
      rpc: async (name: string, args: Record<string, unknown>) => {
        if (name === "get_document_derived_content") {
          const row = world.rows.find(
            ({ kind, versionRef }) =>
              kind === args.p_kind && versionRef === args.p_version_ref,
          );
          return {
            data: row
              ? {
                  id: DOCUMENT,
                  versionRef: row.versionRef,
                  rendition: "original",
                  kind: row.kind,
                  itemKey: "all",
                  payload: row.payload,
                  blobBucket: null,
                  blobPath: null,
                  blobContentType: null,
                  blobBytes: null,
                  createdAt: "2026-01-01T00:00:00Z",
                }
              : null,
            error: null,
          };
        }
        return { data: null, error: { message: `not here: ${name}` } };
      },
    }),
    provider: {
      capabilities: new Set(["page_text"]),
      pageCount: async () => ({ ok: true, pageCount }),
      pageText: async (
        _: unknown,
        { pageIndexes }: { pageIndexes: number[] },
      ) => {
        world.reads += 1;
        if (!world.engine.ok) {
          return {
            ...world.engine,
            message: "failed",
            operation: "page_text",
            retryable: true,
          };
        }
        if (pageIndexes.some((index) => world.badPages.has(index))) {
          return {
            ok: false,
            code: "trap",
            message: "failed",
            operation: "page_text",
            retryable: false,
          };
        }
        return {
          ok: true,
          pageCount,
          pages: pageIndexes.map(enginePage),
          phrases: [],
          regions: [],
        };
      },
    },
  } as unknown as Deps;
  const read = (input: Parameters<typeof getPageTextCached>[2] = {}) =>
    getPageTextCached(CALLER, DOCUMENT, input, deps);
  return { world, read, deps };
};

const quiet = (t: { mock: { method: typeof test.mock.method } }) => {
  t.mock.method(console, "error", () => undefined);
  t.mock.method(console, "warn", () => undefined);
};

test("text in memory is not read again, and access is checked at every call", async (t) => {
  quiet(t);
  const { world, read } = await setUp();
  assert.ok((await read()).ok);
  const again = await read();
  assert.ok(again.ok && "pages" in again.text);
  assert.equal(world.reads, 1, "the file is opened once");

  world.allowed = false;
  const closed = await read();
  assert.deepEqual(closed.ok && closed.text, { status: "not_accessible" });

  world.allowed = null;
  const unread = await read();
  assert.equal(unread.ok, false, "a right that cannot be read is no answer");
  assert.equal(!unread.ok && unread.status, 500);

  world.allowed = true;
  world.deleting = true;
  const deleting = await read();
  assert.deepEqual(deleting.ok && deleting.text, { status: "not_accessible" });
  assert.equal(world.reads, 1);
});

test("a replaced file is read anew, and the older version is refused", async (t) => {
  quiet(t);
  const { world, read } = await setUp();
  const first = await read();
  assert.ok(first.ok && "pages" in first.text);
  const { versionRef } = first.text;
  world.storagePath = "workspaces/b.pdf";
  world.textOf = (pageIndex) => `new ${pageIndex}`;
  const stale = await read({ versionRef });
  assert.equal(!stale.ok && stale.code, "VERSION_CHANGED");
  const current = await read();
  assert.ok(current.ok && "pages" in current.text);
  assert.equal(current.text.pages[0].text, "new 0");
  assert.notEqual(current.text.versionRef, versionRef);
});

test("text stored under the rules of an earlier release is never used", async (t) => {
  quiet(t);
  const { world, read } = await setUp({ pages: 1 });
  const { computeVersionRef } =
    await import("@/modules/documents/server/versionRef");
  const versionRef = computeVersionRef({
    workspaceId: WORKSPACE,
    documentId: DOCUMENT,
    storagePath: world.storagePath,
  });
  const fresh = await read();
  assert.ok(fresh.ok && "pages" in fresh.text);
  const stored = (kind: string, text: string) => ({
    kind,
    versionRef,
    payload: {
      versionRef,
      rendition: "original",
      pageCount: 1,
      pages: [{ ...(fresh.text as { pages: object[] }).pages[0], text }],
    },
  });
  for (const [rows, expected, reads] of [
    [[stored("page_text", "old"), stored("page_text_2", "old")], "page 0", 1],
    [[stored("page_text_3", "kept")], "kept", 0],
  ] as const) {
    const next = await setUp({ pages: 1 });
    next.world.rows = [...rows];
    const answer = await next.read();
    assert.ok(answer.ok && "pages" in answer.text);
    assert.equal(answer.text.pages[0].text, expected);
    assert.equal(next.world.reads, reads);
  }
});

test("a passing failure is not kept, so the next call reads the text", async (t) => {
  quiet(t);
  for (const code of [
    "deadline_exceeded",
    "queue_busy",
    "worker_boot_failed",
  ]) {
    const { world, read } = await setUp();
    world.engine = { ok: false, code };
    assert.equal((await read()).ok, false, code);
    world.engine = { ok: true };
    const answer = await read();
    assert.ok(answer.ok && "pages" in answer.text, code);
    assert.equal(answer.text.status, "ok");
  }
});

test("a file missing in storage, one that is too large and a storage that is down each say so", async (t) => {
  quiet(t);
  for (const [status, httpStatus, code] of [
    [404, 410, "FILE_MISSING"],
    [413, 413, "DOCUMENT_TOO_LARGE"],
    [500, 503, "RENDITION_UNAVAILABLE"],
  ] as const) {
    const { world, read } = await setUp();
    world.download = { ok: false, status };
    const answer = await read();
    assert.equal(!answer.ok && answer.code, code);
    assert.equal(!answer.ok && answer.status, httpStatus);
    assert.equal(world.reads, 0);
  }
});

test("a page that crashed the engine is kept as failed and read again only on request", async (t) => {
  quiet(t);
  const { world, read } = await setUp({ pages: 3 });
  world.badPages.add(1);
  const reasons = (answer: Awaited<ReturnType<typeof read>>) =>
    answer.ok && "pages" in answer.text
      ? answer.text.pages.map(({ reason }) => reason)
      : null;
  assert.deepEqual(reasons(await read()), [null, "too_complex", null]);
  const { reads } = world;
  assert.deepEqual(reasons(await read()), [null, "too_complex", null]);
  assert.equal(world.reads, reads, "not tried again by itself");
  world.badPages.clear();
  assert.deepEqual(reasons(await read({ retry: true })), [null, null, null]);
  assert.equal(world.reads, reads + 1, "only the failed page");
  assert.deepEqual(reasons(await read()), [null, null, null]);
});

test("an answer stays under the limit and says where to go on", async (t) => {
  quiet(t);
  const pages = 9;
  const maxBytes = 4 * 1024 * 1024;
  const { world, read } = await setUp({ pages });
  // About 1 MB a page; page 5 alone is over the limit.
  world.textOf = (pageIndex) =>
    "ä".repeat((pageIndex === 5 ? 2_400_000 : 500_000) + pageIndex);
  const seen: number[] = [];
  let from: number | null = 0;
  while (from !== null) {
    const answer = await read({ pages: { from }, maxBytes });
    assert.ok(answer.ok && "pages" in answer.text);
    assert.ok(
      Buffer.byteLength(JSON.stringify(answer.text.pages)) <= maxBytes,
      `from page ${from}`,
    );
    for (const page of answer.text.pages) {
      seen.push(page.pageIndex);
      if (page.pageIndex === 5) {
        assert.equal(page.reason, "too_complex");
        assert.equal(page.text, "", "never a part of a page");
      }
    }
    from = answer.text.nextPage;
  }
  assert.deepEqual(
    seen,
    Array.from({ length: pages }, (_, index) => index),
  );
});

test("a picture file is one page that has to be recognized, without opening it", async (t) => {
  quiet(t);
  for (const fileType of ["png", "jpg", "webp"]) {
    const { world, read } = await setUp({ fileType });
    const answer = await read();
    assert.ok(answer.ok && "pages" in answer.text, fileType);
    assert.equal(answer.text.status, "image_only_pages");
    assert.deepEqual(
      answer.text.pages.map(({ reason }) => reason),
      ["scan"],
    );
    assert.equal(world.downloads, 0);
  }
  const { read } = await setUp({ fileType: "mp4" });
  const video = await read();
  assert.deepEqual(video.ok && video.text, { status: "unsupported_format" });
});
