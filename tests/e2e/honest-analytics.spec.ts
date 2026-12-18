import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { DWELL_REPORT_INTERVAL_MS } from "../../src/lib/analytics/reportedDuration";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import {
  getLinkAnalyticsTotals,
  insertLink,
  waitForDocumentByTitle,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import { postPublicEvent, resolvePublicDocumentLink } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";

// The promised numbers (DK-15): two minutes without input stops PDF time, and
// one report adds at most a minute.
const IDLE_LIMIT_MS = 2 * 60_000;
const MAX_REPORTED_DURATION_MS = 60_000;
const RESUMED_READING_MS = 45_000;

// A headless browser that names itself in its user agent, as headless Chrome
// does by default.
const HEADLESS_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36";
// Makes this local run filter headless browsers exactly as a hosted build does.
const STRICT_BOT_FILTER_HEADERS = { "x-dockosha-e2e-strict-bot-filter": "1" };

const PDF_TITLE = "honest-reading.pdf";

const createReadingPdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1) {
    const page = pdf.addPage([612, 792]);
    page.drawText(`Honest reading time, page ${pageNumber}`, {
      x: 60,
      y: 700,
      size: 24,
      font,
    });
  }
  return await pdf.save();
};

const expectPdfReady = async (page: Page): Promise<void> => {
  const ready = page.locator('[data-dk-pdf-state="ready"]');
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(ready.or(retry)).toBeVisible({ timeout: 45_000 });
  if (await retry.isVisible().catch(() => false)) {
    await retry.click();
  }
  await expect(ready).toBeVisible({ timeout: 45_000 });
};

type EventPayload = { event?: unknown; durationMs?: unknown };

const readEventPayload = (request: Request): EventPayload | null => {
  try {
    const data: unknown = request.postDataJSON();
    return data && typeof data === "object" ? (data as EventPayload) : null;
  } catch {
    return null;
  }
};

const isEventPost = (request: Request, event?: string): boolean => {
  if (request.method() !== "POST") return false;
  if (new URL(request.url()).pathname !== "/api/public/events") return false;
  return event === undefined || readEventPayload(request)?.event === event;
};

const waitForEventResponse = (page: Page, event: string): Promise<Response> =>
  page.waitForResponse((response) => isEventPost(response.request(), event), {
    timeout: 90_000,
  });

type EventPost = { event: string; status: number };

// Follows the viewer's analytics posts so a phase can wait until every report
// its timers sent has been answered (and so recorded).
const trackEventPosts = (page: Page) => {
  const pending = new Set<Request>();
  let answered: EventPost[] = [];
  const finish = async (request: Request): Promise<void> => {
    if (!pending.has(request)) return;
    const response = await request.response().catch(() => null);
    answered.push({
      event: String(readEventPayload(request)?.event ?? "unknown"),
      status: response?.status() ?? 0,
    });
    pending.delete(request);
  };
  page.on("request", (request) => {
    if (isEventPost(request)) pending.add(request);
  });
  page.on("requestfinished", (request) => void finish(request));
  page.on("requestfailed", (request) => void finish(request));

  return {
    settle: async (): Promise<void> => {
      // Real time for React effects to hand their reports to the network.
      await page.waitForTimeout(1_000);
      await expect.poll(() => pending.size, { timeout: 30_000 }).toBe(0);
    },
    take: (): EventPost[] => {
      const taken = answered;
      answered = [];
      return taken;
    },
  };
};

const linkTimeMs = async (linkId: string): Promise<number> =>
  (await getLinkAnalyticsTotals(linkId)).timeMs;

test.describe("Honest reading time and view counts @core", () => {
  let setupContext: BrowserContext | undefined;
  let scratchDirectory: string | undefined;
  let workspaceId: string;
  let readingDocument: DocumentRow;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const scratchRoot = path.join(process.cwd(), "tmp");
    await mkdir(scratchRoot, { recursive: true });
    scratchDirectory = await mkdtemp(
      path.join(scratchRoot, "e2e-honest-analytics-"),
    );
    const pdfPath = path.join(scratchDirectory, PDF_TITLE);
    await writeFile(pdfPath, await createReadingPdf());

    setupContext = await browser.newContext();
    const page = await setupContext.newPage();
    const workspace = await provisionCoreWorkspace(page);
    workspaceId = workspace.workspaceId;
    await uploadDocumentsViaModal(page, [pdfPath]);
    readingDocument = await waitForDocumentByTitle({
      workspaceId,
      title: PDF_TITLE,
      dataRoomId: null,
    });
  });

  test.afterAll(async () => {
    try {
      await setupContext?.close();
    } finally {
      if (scratchDirectory) {
        await rm(scratchDirectory, { recursive: true, force: true });
      }
    }
  });

  // Each test reads its own link, so its numbers start at zero.
  const createLink = async (name: string): Promise<LinkRow> =>
    await insertLink({
      workspace_id: workspaceId,
      document_id: readingDocument.id,
      created_by: readingDocument.created_by,
      name: uniqueName(name),
      // Nothing but the analytics under test changes what the viewer sees.
      apply_watermark: false,
      screenshot_protection: false,
    });

  const newViewerPage = async (context: BrowserContext): Promise<Page> => {
    await seedDeniedAnalyticsConsentCookie(context);
    const page = await context.newPage();
    // Installed before the page loads; time still flows until a test pauses it.
    await page.clock.install();
    return page;
  };

  const openLink = async (page: Page, link: LinkRow): Promise<void> => {
    await page.goto(`/d/${readingDocument.id}/${link.id}`, {
      waitUntil: "domcontentloaded",
    });
  };

  test("an idle PDF tab stops adding time after two minutes and input resumes it", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const link = await createLink("Idle PDF tab");
    const context = await browser.newContext();
    try {
      const page = await newViewerPage(context);
      const posts = trackEventPosts(page);
      const view = waitForEventResponse(page, "view");
      await openLink(page, link);
      expect((await view).status()).toBe(200);
      await expectPdfReady(page);

      // From here the tab's time moves only when the test moves it.
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
      await posts.settle();
      posts.take();
      const beforeReading = await linkTimeMs(link.id);

      // Reading: one input, then two and a half minutes without any. Only the
      // two minutes after the input (plus the report already under way when
      // it came) count.
      await page.mouse.move(240, 260);
      await page.clock.runFor(150_000);
      await posts.settle();
      const afterReading = await linkTimeMs(link.id);
      const readingMs = afterReading - beforeReading;
      expect(readingMs).toBeGreaterThanOrEqual(
        IDLE_LIMIT_MS - DWELL_REPORT_INTERVAL_MS,
      );
      expect(readingMs).toBeLessThanOrEqual(
        IDLE_LIMIT_MS + DWELL_REPORT_INTERVAL_MS,
      );
      expect(posts.take().filter((post) => post.status !== 200)).toEqual([]);

      // Idle: five more minutes without input send and add nothing.
      await page.clock.runFor(300_000);
      await posts.settle();
      expect(posts.take().filter((post) => post.event === "page_view")).toEqual(
        [],
      );
      expect(await linkTimeMs(link.id)).toBe(afterReading);

      // New input resumes counting. Reports go out every interval, so all but
      // the last part of the 45 seconds is recorded by the end.
      await page.mouse.move(320, 300);
      // Real time for React to start the new reading segment.
      await page.waitForTimeout(1_000);
      await page.clock.runFor(RESUMED_READING_MS);
      await posts.settle();
      const resumedMs = (await linkTimeMs(link.id)) - afterReading;
      expect(resumedMs).toBeGreaterThanOrEqual(
        RESUMED_READING_MS - DWELL_REPORT_INTERVAL_MS - 1_000,
      );
      expect(resumedMs).toBeLessThanOrEqual(RESUMED_READING_MS);
      expect(posts.take().filter((post) => post.status !== 200)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("a posted section_time of 3,600,000 ms records 60,000", async ({
    browser,
  }) => {
    const link = await createLink("Oversized reports");
    const context = await browser.newContext();
    try {
      expect(
        await resolvePublicDocumentLink({
          request: context.request,
          linkId: link.id,
          documentId: readingDocument.id,
        }),
      ).toBe(200);
      const sessionId = randomUUID();

      const sectionTime = await postPublicEvent({
        request: context.request,
        linkId: link.id,
        documentId: readingDocument.id,
        event: "section_time",
        sessionId,
        durationMs: 3_600_000,
        sectionOffset: 0,
      });
      expect(sectionTime).toMatchObject({ success: true });
      expect(sectionTime).not.toHaveProperty("skippedReason");
      await expect
        .poll(() => linkTimeMs(link.id))
        .toBe(MAX_REPORTED_DURATION_MS);

      // page_view, the other event with a duration, is capped the same way.
      await postPublicEvent({
        request: context.request,
        linkId: link.id,
        documentId: readingDocument.id,
        event: "page_view",
        sessionId,
        durationMs: 3_600_000,
        pageNumber: 1,
      });
      await expect
        .poll(() => linkTimeMs(link.id))
        .toBe(2 * MAX_REPORTED_DURATION_MS);
    } finally {
      await context.close();
    }
  });

  test("with the strict bot-filter header a headless viewer adds no view, time or visit", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const link = await createLink("Strict headless viewer");
    const context = await browser.newContext({
      userAgent: HEADLESS_USER_AGENT,
      extraHTTPHeaders: STRICT_BOT_FILTER_HEADERS,
    });
    try {
      const page = await newViewerPage(context);
      const view = waitForEventResponse(page, "view");
      const pageView = waitForEventResponse(page, "page_view");
      await openLink(page, link);
      // The document still opens; only its analytics are skipped.
      await expectPdfReady(page);
      expect(await (await view).json()).toMatchObject({
        success: true,
        skippedReason: "bot",
      });

      // The viewer's own reading-time report is skipped too.
      await page.clock.runFor(DWELL_REPORT_INTERVAL_MS + 2_000);
      expect(await (await pageView).json()).toMatchObject({
        success: true,
        skippedReason: "bot",
      });

      // So is a large reading time posted straight to the API.
      expect(
        await postPublicEvent({
          request: context.request,
          linkId: link.id,
          documentId: readingDocument.id,
          event: "section_time",
          sessionId: randomUUID(),
          durationMs: 3_600_000,
          sectionOffset: 0,
          headers: {
            "user-agent": HEADLESS_USER_AGENT,
            ...STRICT_BOT_FILTER_HEADERS,
          },
        }),
      ).toMatchObject({ success: true, skippedReason: "bot" });

      expect(await getLinkAnalyticsTotals(link.id)).toEqual({
        views: 0,
        timeMs: 0,
        viewers: 0,
      });
    } finally {
      await context.close();
    }
  });

  test("without the strict header, local test views from a headless browser still record", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const link = await createLink("Local headless viewer");
    const context = await browser.newContext({
      userAgent: HEADLESS_USER_AGENT,
    });
    try {
      const page = await newViewerPage(context);
      const view = waitForEventResponse(page, "view");
      const pageView = waitForEventResponse(page, "page_view");
      await openLink(page, link);
      await expectPdfReady(page);
      const viewBody: unknown = await (await view).json();
      expect(viewBody).toMatchObject({ success: true });
      expect(viewBody).not.toHaveProperty("skippedReason");

      await page.clock.runFor(DWELL_REPORT_INTERVAL_MS + 2_000);
      const pageViewBody: unknown = await (await pageView).json();
      expect(pageViewBody).toMatchObject({ success: true });
      expect(pageViewBody).not.toHaveProperty("skippedReason");

      await expect
        .poll(async () => {
          const totals = await getLinkAnalyticsTotals(link.id);
          return totals.views > 0 && totals.timeMs > 0 && totals.viewers > 0;
        })
        .toBe(true);
    } finally {
      await context.close();
    }
  });
});
