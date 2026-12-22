import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Response,
} from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { strToU8, zipSync } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { Database } from "../../src/types/generated/supabase";
import {
  insertLink,
  waitForDocumentByTitle,
  type DocumentRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import { getE2EEnv } from "./helpers/env";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";

// Sprint 3 (DK-70), fix round 9, finding 1: on staging, /pdfjs/* answered 404
// with an HTML page, so a native PDF and a converted DOCX reached Ready but
// did not render for the owner or on a public link, and viewers could not
// anchor a comment. Run this against a server built the hosted way (`pnpm
// build` from a clean checkout, then `next start`): the managed e2e web
// server copies the assets itself, so only such a build shows the fault.
//
// Each viewer here must render, and every PDF.js and engine browser asset it
// asks for must answer 200 with its own type, never the HTML page.

let service: ReturnType<typeof createClient<Database>> | null = null;
const db = () => {
  if (service) return service;
  const env = getE2EEnv();
  service = createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false, autoRefreshToken: false },
    },
  );
  return service;
};

const PDF_TITLE = "round9-native.pdf";
const DOCX_TITLE = "round9-converted.docx";

const makePdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([612, 792]).drawText("Round 9 preview TARGETWORD check", {
    x: 72,
    y: 700,
    font,
    size: 20,
  });
  return pdf.save();
};

// The smallest Word file: one paragraph.
const makeDocx = (): Uint8Array =>
  zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Round 9 converted Word file</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>',
    ),
  });

type AssetAnswer = { path: string; status: number; type: string };

/** Records every answer for /pdfjs/* and /wasm/* on the page. */
const watchViewerAssets = (page: Page): AssetAnswer[] => {
  const answers: AssetAnswer[] = [];
  page.on("response", (response: Response) => {
    const url = new URL(response.url());
    if (!/^\/(pdfjs|wasm)\//.test(url.pathname)) return;
    answers.push({
      path: url.pathname,
      status: response.status(),
      type: response.headers()["content-type"] ?? "",
    });
  });
  // A request that fails before any answer (aborted, refused) counts too.
  page.on("requestfailed", (request) => {
    const url = new URL(request.url());
    if (!/^\/(pdfjs|wasm)\//.test(url.pathname)) return;
    answers.push({ path: url.pathname, status: 0, type: "request failed" });
  });
  return answers;
};

const expectAssetsServed = (answers: AssetAnswer[], label: string) => {
  console.log(
    `[fact] ${label}: ${answers.length} viewer asset answers: ${[...new Set(answers.map((a) => `${a.path} ${a.status} ${a.type}`))].join("; ")}`,
  );
  const paths = answers.map((answer) => answer.path);
  expect(paths, `${label} loads the PDF.js worker`).toContain(
    "/pdfjs/pdf.worker.min.mjs",
  );
  expect(paths, `${label} loads the PDF.js viewer stylesheet`).toContain(
    "/pdfjs/pdf_viewer.css",
  );
  const typeOf = (path: string) =>
    answers.filter((answer) => answer.path === path).map((a) => a.type);
  for (const type of typeOf("/pdfjs/pdf.worker.min.mjs")) {
    expect(type, `${label}: the worker is JavaScript`).toMatch(/javascript/);
  }
  for (const type of typeOf("/pdfjs/pdf_viewer.css")) {
    expect(type, `${label}: the stylesheet is CSS`).toMatch(/text\/css/);
  }
  for (const answer of answers) {
    expect([200, 304], `${label}: ${answer.path}`).toContain(answer.status);
    expect(
      answer.type,
      `${label}: ${answer.path} is not the HTML page`,
    ).not.toMatch(/text\/html/);
  }
};

const expectPdfReady = async (page: Page): Promise<void> => {
  await expect(page.locator('[data-dk-pdf-state="ready"]')).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.locator('[data-dk-text-layer="0"]')).toBeVisible({
    timeout: 30_000,
  });
};

const waitForConversion = async (documentId: string): Promise<string> => {
  let status = "";
  await expect
    .poll(
      async () => {
        const { data } = await db()
          .from("documents")
          .select("conversion_status")
          .eq("id", documentId)
          .single();
        status = data?.conversion_status ?? "";
        return status;
      },
      { timeout: 180_000, intervals: [1_000, 2_000, 5_000] },
    )
    .toMatch(/^(completed|failed)$/);
  return status;
};

/** Selects TARGETWORD on the first page by dragging across it. */
const dragTargetWord = async (page: Page): Promise<void> => {
  const layer = page.locator('[data-dk-text-layer="0"]');
  await layer.scrollIntoViewIfNeeded();
  const points = await layer.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && !node.textContent?.includes("TARGETWORD"))
      node = walker.nextNode();
    if (!node?.textContent) throw new Error("the text layer has no TARGETWORD");
    const at = node.textContent.indexOf("TARGETWORD");
    const rect = (from: number) => {
      const range = document.createRange();
      range.setStart(node!, from);
      range.setEnd(node!, from + 1);
      const box = range.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    };
    return { start: rect(at), end: rect(at + "TARGETWORD".length - 1) };
  });
  await page.mouse.move(points.start.x - 3, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x + 3, points.end.y, { steps: 12 });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toContain("TARGETWORD");
};

test.describe
  .serial("Ground floor round 9: previews on a hosted-style build @ground-floor", () => {
  test.setTimeout(300_000);

  let context: BrowserContext;
  let owner: Page;
  let workspaceId: string;
  let pdf: DocumentRow;
  let docx: DocumentRow;
  let scratch = "";

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    context = await browser.newContext();
    owner = await context.newPage();
    workspaceId = (await provisionCoreWorkspace(owner)).workspaceId;
    await mkdir(path.join(process.cwd(), "tmp"), { recursive: true });
    scratch = await mkdtemp(
      path.join(process.cwd(), "tmp", "round9-previews-"),
    );
    const pdfPath = path.join(scratch, PDF_TITLE);
    const docxPath = path.join(scratch, DOCX_TITLE);
    await writeFile(pdfPath, await makePdf());
    await writeFile(docxPath, makeDocx());
    await uploadDocumentsViaModal(owner, [pdfPath, docxPath]);
    [pdf, docx] = await Promise.all(
      [PDF_TITLE, DOCX_TITLE].map((title) =>
        waitForDocumentByTitle({ workspaceId, title, dataRoomId: null }),
      ),
    );
    expect(await waitForConversion(docx.id), "the DOCX converts").toBe(
      "completed",
    );
  });

  test.afterAll(async () => {
    await context?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  test("a native PDF and a converted DOCX render for the owner, with every viewer asset served", async () => {
    for (const document of [pdf, docx]) {
      const page = await context.newPage();
      const answers = watchViewerAssets(page);
      try {
        await page.goto(`/documents/view/${document.id}`, {
          waitUntil: "domcontentloaded",
        });
        await expectPdfReady(page);
        expectAssetsServed(answers, `owner ${document.title}`);
      } finally {
        await page.close();
      }
    }
  });

  test("both render on a public link, with every viewer asset served", async ({
    browser,
  }) => {
    for (const document of [pdf, docx]) {
      const link = await insertLink({
        workspace_id: workspaceId,
        document_id: document.id,
        created_by: document.created_by,
        name: uniqueName("Round 9 preview"),
        apply_watermark: false,
        can_download: false,
      });
      const viewer = await browser.newContext();
      try {
        const page = await viewer.newPage();
        const answers = watchViewerAssets(page);
        await page.goto(`/d/${document.id}/${link.id}`, {
          waitUntil: "domcontentloaded",
        });
        await expectPdfReady(page);
        expectAssetsServed(answers, `public ${document.title}`);
      } finally {
        await viewer.close();
      }
    }
  });

  test("on a private-comments link, two verified viewers each anchor a comment and see only their own", async ({
    browser,
  }) => {
    const link = await insertLink({
      workspace_id: workspaceId,
      document_id: pdf.id,
      created_by: pdf.created_by,
      name: uniqueName("Round 9 private comments"),
      apply_watermark: false,
      comments_enabled: true,
      email_verification: true,
      comments_visibility: "private",
    });
    const openAs = async (b: Browser, email: string) => {
      const viewer = await b.newContext();
      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: link.id,
        documentId: pdf.id,
        email,
      });
      const page = await viewer.newPage();
      await page.goto(`/d/${pdf.id}/${link.id}`, {
        waitUntil: "domcontentloaded",
      });
      await expectPdfReady(page);
      await page.getByRole("switch", { name: "Show comments" }).click();
      return { viewer, page };
    };
    const comment = async (page: Page, text: string): Promise<string> => {
      const before = await page
        .locator("[data-dk-comment-thread-id]")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-dk-comment-thread-id")),
        );
      await dragTargetWord(page);
      await page.getByRole("button", { name: "Add comment" }).click();
      await page.getByRole("textbox", { name: "Add a comment…" }).fill(text);
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      let created = "";
      await expect
        .poll(
          async () => {
            const ids = await page
              .locator("[data-dk-comment-thread-id]")
              .evaluateAll((nodes) =>
                nodes.map((node) =>
                  node.getAttribute("data-dk-comment-thread-id"),
                ),
              );
            created = ids.find((id) => id && !before.includes(id)) ?? "";
            return created;
          },
          { timeout: 30_000 },
        )
        .not.toBe("");
      return created;
    };
    const threadIds = (page: Page) =>
      page
        .locator("[data-dk-comment-thread-id]")
        .evaluateAll((nodes) => [
          ...new Set(
            nodes.map((node) => node.getAttribute("data-dk-comment-thread-id")),
          ),
        ]);

    const alice = await openAs(browser, uniqueEmail("round9-alice"));
    const bob = await openAs(browser, uniqueEmail("round9-bob"));
    try {
      const aliceThread = await comment(alice.page, "Alice's round 9 note");
      const bobThread = await comment(bob.page, "Bob's round 9 note");
      expect(bobThread).not.toBe(aliceThread);
      // Bob's own thread is on screen, so his list has loaded: Alice's is not.
      expect(await threadIds(bob.page)).toEqual([bobThread]);
      await expect(bob.page.getByText("Alice's round 9 note")).toHaveCount(0);

      await alice.page.reload({ waitUntil: "domcontentloaded" });
      await expectPdfReady(alice.page);
      await alice.page.getByRole("switch", { name: "Show comments" }).click();
      await expect(
        alice.page
          .locator(`[data-dk-comment-thread-id="${aliceThread}"]`)
          .first(),
      ).toBeVisible({
        timeout: 30_000,
      });
      expect(await threadIds(alice.page)).toEqual([aliceThread]);
      await expect(alice.page.getByText("Bob's round 9 note")).toHaveCount(0);
    } finally {
      await alice.viewer.close();
      await bob.viewer.close();
    }
  });
});
