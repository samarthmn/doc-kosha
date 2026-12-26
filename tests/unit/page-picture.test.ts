import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

// DK-134: a picture of a whole page (getPagePicture), and the reason of a page
// that cannot be read, from the engine's answer to the services. The engine is
// a stand-in here, because the locked 0.0.29 release has neither; the drawing
// process is the real one.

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
const CALLER = {
  workspaceId: WORKSPACE,
  userId: USER,
  actor: { type: "member" as const, userId: USER },
};
const REASONS = [
  "damaged",
  "too_complex",
  "unsupported",
  "visibility_unclear",
  "scan",
  "unknown_letters",
  "no_text",
] as const;

/** One page of 200 x 200 pt; a comment is drawn over it when given. */
const makePdf = (content: string, comment?: string): Uint8Array => {
  const stream = (dict: string, data: string) =>
    `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R ${
      comment
        ? "/Annots [<< /Type /Annot /Subtype /Square /F 4 /Rect [0 0 200 200] /AP << /N 5 0 R >> >>]"
        : ""
    } >>`,
    stream("", content),
    stream("/Type /XObject /Subtype /Form /BBox [0 0 200 200]", comment ?? ""),
  ];
  let out = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
};

/** Red on the left half, green on the right half. */
const TWO_HALVES = "1 0 0 rg 0 0 100 200 re f 0 1 0 rg 100 0 100 200 re f";

type EnginePage = Record<string, unknown>;
const enginePage = (pageIndex: number, more: EnginePage = {}): EnginePage => ({
  pageIndex,
  page: {
    box: { left: 0, bottom: 0, width: 200, height: 200 },
    rotation: 0,
    displayedWidth: 200,
    displayedHeight: 200,
  },
  failure: null,
  text: "",
  hasVisibleText: false,
  imageOnly: false,
  needsRecognition: true,
  reason: "scan",
  hasCommentText: false,
  empty: false,
  visibleImages: 0,
  leftOut: {
    invisible: 0,
    clipped: 0,
    covered: 0,
    outsidePage: 0,
    unmapped: 0,
  },
  imageAvailable: false,
  images: [],
  leftOutImages: 0,
  ...more,
});

const documentDeps = (
  pdf: Uint8Array,
  options: { allowed?: () => boolean; storagePath?: () => string } = {},
) => {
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
        file_type: "pdf",
        storage_path: options.storagePath?.() ?? "workspaces/a.pdf",
        converted_storage_path: null,
        conversion_status: "completed",
      },
      error: null,
    }),
  };
  return {
    createServiceClient: () => ({ from: () => query }),
    hasPermission: async () => options.allowed?.() ?? true,
    downloadBounded: async () => ({ ok: true, buffer: pdf }),
  };
};

const getPicture = async (options: {
  pdf?: Uint8Array;
  page?: EnginePage;
  capabilities?: string[];
  draw?: () => Promise<unknown>;
  allowed?: () => boolean;
  storagePath?: () => string;
  timeoutMs?: number;
}) => {
  const { getPagePicture } =
    await import("@/modules/documents/server/pagePicture");
  type Deps = NonNullable<Parameters<typeof getPagePicture>[4]>;
  const deps = {
    ...documentDeps(options.pdf ?? makePdf(TWO_HALVES), options),
    provider: {
      capabilities: new Set(options.capabilities ?? ["page_images"]),
      pageImages: async () => ({
        ok: true,
        pageCount: 1,
        pages: [options.page ?? enginePage(0)],
      }),
    },
    ...(options.draw ? { draw: options.draw } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  } as unknown as Deps;
  return getPagePicture(CALLER, DOCUMENT, 0, {}, deps);
};

/** Colours at the middle of the left and of the right half. */
const halves = async (jpeg: Uint8Array) => {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(Buffer.from(jpeg));
  const context = createCanvas(image.width, image.height).getContext("2d");
  context.drawImage(image, 0, 0);
  const colour = (x: number) => {
    const [r, g, b] = context.getImageData(
      Math.floor(image.width * x),
      Math.floor(image.height / 2),
      1,
      1,
    ).data;
    const near = (value: number, wanted: number) =>
      Math.abs(value - wanted) < 12;
    if (near(r, 255) && near(g, 0) && near(b, 0)) return "red";
    if (near(r, 0) && near(g, 255) && near(b, 0)) return "green";
    if (near(r, 0) && near(g, 0) && near(b, 0)) return "black";
    if (near(r, 255) && near(g, 255) && near(b, 255)) return "white";
    return `${r},${g},${b}`;
  };
  return {
    width: image.width,
    colours: [colour(0.25), colour(0.75)],
  };
};

const drawnColours = async (pdf: Uint8Array) => {
  const result = await getPicture({ pdf });
  assert.ok(result.ok && result.picture.status === "ok");
  assert.equal(result.picture.contentType, "image/jpeg");
  assert.ok(result.picture.bytes.byteLength <= 3 * 1024 * 1024);
  return halves(result.picture.bytes);
};

const drawingProcesses = (): string[] => {
  try {
    return execFileSync("ps", ["-o", "args=", "--ppid", String(process.pid)], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line.includes("draw-page.mjs"));
  } catch {
    return [];
  }
};

test("the page is drawn at 200 dpi, without what a box, a clip or a comment hides", async () => {
  const plain = await drawnColours(makePdf(TWO_HALVES));
  assert.deepEqual(plain.colours, ["red", "green"]);
  assert.equal(plain.width, Math.floor((200 / 72) * 200));

  const box = `${TWO_HALVES} 0 g 0 0 100 200 re f`;
  assert.deepEqual((await drawnColours(makePdf(box))).colours, [
    "black",
    "green",
  ]);
  const clip = `q 100 0 100 200 re W n ${TWO_HALVES} Q`;
  assert.deepEqual((await drawnColours(makePdf(clip))).colours, [
    "white",
    "green",
  ]);
  const comment = makePdf(TWO_HALVES, "0 g 0 0 100 200 re f");
  assert.deepEqual((await drawnColours(comment)).colours, ["black", "green"]);
});

test("a page or picture the engine refuses is never drawn; one it cannot follow is", async () => {
  let drawn = 0;
  const draw = async () => {
    drawn += 1;
    return { status: "ok", jpeg: Uint8Array.of(1) };
  };
  const answer = async (page: EnginePage) => {
    const result = await getPicture({ page: enginePage(0, page), draw });
    assert.ok(result.ok);
    return result.picture;
  };
  for (const reason of ["damaged", "too_complex"]) {
    assert.deepEqual(await answer({ reason }), { status: "refused", reason });
  }
  for (const drawRefusal of ["damaged", "too_complex", "unsupported"]) {
    const images = [{ drawRefusal: null }, { drawRefusal }];
    assert.deepEqual(await answer({ images }), {
      status: "refused",
      reason: drawRefusal,
    });
  }
  assert.equal(drawn, 0);
  for (const reason of ["unsupported", "visibility_unclear", "scan", null]) {
    assert.equal((await answer({ reason })).status, "ok", String(reason));
  }
  assert.equal(drawn, 4);
});

test("an engine without page images or without the scan check answers engine_unsupported", async () => {
  const draw = async () => assert.fail("nothing may be drawn");
  const released = await getPicture({ capabilities: [], draw });
  assert.deepEqual(released.ok && released.picture, {
    status: "engine_unsupported",
  });
  for (const page of [{ reason: undefined }, { images: [{}] }]) {
    const older = await getPicture({ page: enginePage(0, page), draw });
    assert.deepEqual(older.ok && older.picture, {
      status: "engine_unsupported",
    });
  }
});

test("a file that is no PDF ends in a refusal, not in an empty picture", async () => {
  const result = await getPicture({ pdf: new Uint8Array(Buffer.from("junk")) });
  assert.deepEqual(result.ok && result.picture, {
    status: "refused",
    reason: "damaged",
  });
});

test("no picture leaves when access ends or the file is replaced while drawing", async () => {
  let allowed = true;
  let storagePath = "workspaces/a.pdf";
  const drawThen = (change: () => void) => async () => {
    change();
    return { status: "ok", jpeg: Uint8Array.of(1) };
  };
  const lost = await getPicture({
    allowed: () => allowed,
    draw: drawThen(() => (allowed = false)),
  });
  assert.deepEqual(lost.ok && lost.picture, { status: "not_accessible" });
  const replaced = await getPicture({
    storagePath: () => storagePath,
    draw: drawThen(() => (storagePath = "workspaces/b.pdf")),
  });
  assert.deepEqual(replaced.ok && replaced.picture, {
    status: "stale_version",
  });
});

test("at most two drawing processes run, with an empty environment, and none is left", async () => {
  const { drawPage } = await import("@/server/pagePicture/drawPage");
  const pdf = makePdf(TWO_HALVES);
  let most = 0;
  const watch = setInterval(() => {
    most = Math.max(most, drawingProcesses().length);
  }, 15);
  const drawings = await Promise.all(
    Array.from({ length: 5 }, () =>
      drawPage(pdf, 0, new AbortController().signal),
    ),
  );
  clearInterval(watch);
  assert.deepEqual(
    drawings.map(({ status }) => status),
    Array(5).fill("ok"),
  );
  assert.ok(most >= 1 && most <= 2, `${most} at once`);

  const stop = new AbortController();
  const stopped = [1, 2, 3].map(() => drawPage(pdf, 0, stop.signal));
  for (let waited = 0; drawingProcesses().length < 2; waited += 1) {
    assert.ok(waited < 200, "the drawing processes did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  stop.abort();
  for (const drawing of stopped) {
    assert.deepEqual(await drawing, { status: "timed_out" });
  }
  assert.deepEqual(drawingProcesses(), []);

  const source = await import("node:fs/promises").then(({ readFile }) =>
    readFile(
      path.join(process.cwd(), "src/server/pagePicture/drawPage.ts"),
      "utf8",
    ),
  );
  assert.match(source, /env: \{\} as NodeJS\.ProcessEnv/u);
});

test("each reason and hasCommentText come out of page text and page images", async () => {
  const { getPageText } = await import("@/modules/documents/server/pageText");
  const { getPageImageManifest } =
    await import("@/modules/documents/server/pageImages");
  const failing = new Set(REASONS.slice(0, 4) as readonly string[]);
  const pages = REASONS.map((reason, index) =>
    enginePage(index, {
      reason,
      hasCommentText: index === 0,
      failure: failing.has(reason)
        ? { kind: "unsupported", code: "unsupported_feature", message: "x" }
        : null,
    }),
  );
  const engine = async () => ({
    ok: true,
    pageCount: pages.length,
    pages,
    regions: [],
    phrases: [],
  });
  const deps = {
    ...documentDeps(Uint8Array.of(1)),
    provider: {
      capabilities: new Set(["page_text", "page_images"]),
      pageCount: async () => ({ ok: true, pageCount: pages.length }),
      pageText: engine,
      pageImages: engine,
    },
  };
  const text = await getPageText(
    CALLER,
    DOCUMENT,
    {},
    deps as unknown as Parameters<typeof getPageText>[3],
  );
  const images = await getPageImageManifest(
    CALLER,
    DOCUMENT,
    deps as unknown as Parameters<typeof getPageImageManifest>[2],
  );
  assert.ok(text.ok && text.text.status === "image_only_pages");
  assert.ok(images.ok && "pages" in images.manifest);
  for (const read of [text.text.pages, images.manifest.pages]) {
    assert.deepEqual(
      read.map(({ reason }) => reason),
      [...REASONS],
    );
    assert.deepEqual(
      read.map(({ hasCommentText }) => hasCommentText),
      REASONS.map((_, index) => index === 0),
    );
  }
});

test("one page over an engine limit is too complex and the others are read", async () => {
  const { getPageText } = await import("@/modules/documents/server/pageText");
  const EXTREME = 5;
  const deps = {
    ...documentDeps(Uint8Array.of(1)),
    provider: {
      capabilities: new Set(["page_text"]),
      pageCount: async () => ({ ok: true, pageCount: 9 }),
      pageText: async (_: unknown, options: { pageIndexes: number[] }) =>
        options.pageIndexes.includes(EXTREME)
          ? {
              ok: false,
              code: "resource_limit",
              message: "too much text",
              operation: "page_text",
              retryable: false,
            }
          : {
              ok: true,
              pageCount: 9,
              regions: [],
              phrases: [],
              pages: options.pageIndexes.map((index) =>
                enginePage(index, {
                  text: `page ${index}`,
                  hasVisibleText: true,
                  needsRecognition: false,
                  reason: null,
                }),
              ),
            },
    },
  };
  const result = await getPageText(
    CALLER,
    DOCUMENT,
    {},
    deps as unknown as Parameters<typeof getPageText>[3],
  );
  assert.ok(result.ok && "pages" in result.text);
  assert.deepEqual(
    result.text.pages.map(({ pageIndex, text, reason }) => [
      pageIndex,
      text,
      reason,
    ]),
    Array.from({ length: 9 }, (_, index) =>
      index === EXTREME
        ? [index, "", "too_complex"]
        : [index, `page ${index}`, null],
    ),
  );
});

/**
 * Reads `pageCount` pages with an engine that fails whenever one of `bad` is
 * among the pages it is asked for. Answers both services and the engine calls.
 */
const readWithBadPages = async (
  pageCount: number,
  bad: readonly number[],
  code: string,
) => {
  const { getPageText } = await import("@/modules/documents/server/pageText");
  const { getPageImageManifest } =
    await import("@/modules/documents/server/pageImages");
  const calls = { page_text: 0, page_images: 0 };
  const engine =
    (operation: keyof typeof calls) =>
    async (_: unknown, options: { pageIndexes: number[] }) => {
      calls[operation] += 1;
      return options.pageIndexes.some((index) => bad.includes(index))
        ? { ok: false, code, message: "failed", operation, retryable: false }
        : {
            ok: true,
            pageCount,
            regions: [],
            phrases: [],
            pages: options.pageIndexes.map((index) =>
              enginePage(index, {
                text: `page ${index}`,
                hasVisibleText: true,
                needsRecognition: false,
                reason: null,
              }),
            ),
          };
    };
  const deps = {
    ...documentDeps(Uint8Array.of(1)),
    provider: {
      capabilities: new Set(["page_text", "page_images"]),
      pageCount: async () => ({ ok: true, pageCount }),
      pageText: engine("page_text"),
      pageImages: engine("page_images"),
    },
  };
  const text = await getPageText(
    CALLER,
    DOCUMENT,
    {},
    deps as unknown as Parameters<typeof getPageText>[3],
  );
  const images = await getPageImageManifest(
    CALLER,
    DOCUMENT,
    deps as unknown as Parameters<typeof getPageImageManifest>[2],
  );
  return { text, images, calls };
};

test("a page that crashes the engine is too complex and the others are read", async () => {
  for (const [pageCount, bad] of [
    [1, [0]],
    [9, [5]],
    [2_000, [1_234]],
    [2_000, [0, 1_999]],
  ] as const) {
    const { text, images } = await readWithBadPages(pageCount, bad, "trap");
    assert.ok(text.ok && "pages" in text.text);
    assert.ok(images.ok && "pages" in images.manifest);
    for (const pages of [text.text.pages, images.manifest.pages]) {
      assert.deepEqual(
        pages.map(({ pageIndex }) => pageIndex),
        Array.from({ length: pageCount }, (_, index) => index),
      );
      assert.deepEqual(
        pages
          .filter(({ reason }) => reason === "too_complex")
          .map(({ pageIndex }) => pageIndex),
        [...bad],
      );
    }
    assert.ok(
      text.text.pages.every(
        ({ pageIndex, text: words }) =>
          words ===
          (bad.some((b) => b === pageIndex) ? "" : `page ${pageIndex}`),
      ),
    );
  }
});

test("a read gives up after 24 engine crashes", async () => {
  const all = Array.from({ length: 2_000 }, (_, index) => index);
  const { text, images, calls } = await readWithBadPages(2_000, all, "trap");
  for (const result of [text, images]) {
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, "ENGINE_FAILED");
  }
  assert.deepEqual(calls, { page_text: 25, page_images: 25 });
});

test("a timeout, a busy engine and one that does not start fail the read at once", async () => {
  for (const [code, expected] of [
    ["deadline_exceeded", "TIMEOUT"],
    ["queue_busy", "ENGINE_FAILED"],
    ["worker_boot_failed", "ENGINE_FAILED"],
    ["internal_error", "ENGINE_FAILED"],
  ]) {
    const { text, images, calls } = await readWithBadPages(9, [5], code);
    for (const result of [text, images]) {
      assert.equal(!result.ok && result.code, expected, code);
    }
    assert.deepEqual(calls, { page_text: 1, page_images: 1 }, code);
  }
});

test("page text is stored under a new kind, so text of older rules is never read", async () => {
  const { PAGE_TEXT_DERIVED_KIND } =
    await import("@/modules/documents/server/derivedContent");
  assert.equal(PAGE_TEXT_DERIVED_KIND, "page_text_2");
});
