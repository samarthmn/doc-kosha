import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { seedLocalData } from "../../scripts/seed-local-data";
import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import type { Database } from "../../src/types/generated/supabase";
import { expectNoA11yViolations } from "./helpers/a11y";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import { keepSecureCookiesOnHttp } from "./helpers/httpCookies";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  waitForFinishedViewAlertJobs,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import {
  findMailpitMessages,
  getNewestMailpitMessageId,
  waitForMailpitMessages,
  waitForOtpCode,
  type MailpitMessage,
} from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// DK-18: the core promise on desktop Chrome, a phone and WebKit. For a
// document link and a room link, an outside viewer passes the email gate by
// keyboard alone and reads; the owner sees the view and its reading time in
// analytics; the view alert reaches Mailpit; and axe finds no WCAG 2.1 A or
// AA problem on the gate or the viewer. The phone and webkit projects run
// only tests tagged @promise-flow (playwright.config.ts).

type LinkInsert = Database["public"]["Tables"]["links"]["Insert"];

const copy = getPublicMessages("en");
const OTP_SUBJECT = "Verification Code";
// The app server ends a visit after 30 s without an event. While the tab is
// open the viewer reports reading time every 10 s, so the visit lasts until
// the tab closes and the alert carries that reading time. The alert's job is
// due 30 s after the visit's first event and, while the visit is still
// active, tries again 60 s later, so the alert arrives between 30 s and about
// 90 s after the tab closes, plus the processor's 1 s poll (see
// view-alerts.spec.ts).
const ALERT_TIMEOUT_MS = 150_000;
// Enough Tab presses to cross the gate from either end.
const MAX_TAB_PRESSES = 30;

const DOCUMENT_TITLE = "Promise flow terms.pdf";
const ROOM_FILE_TITLE = "Promise flow deck.pdf";
const PAGE_TEXT = "Promise flow page";
const PAGE_COUNT = 3;

// Two of the seed's outside viewers, on different domains.
const [documentViewer, , roomViewer] = seedLocalData().outsideViewers;

const NON_ZERO_CLOCK = /^(?!00:00:00$)\d{2}:\d{2}:\d{2}$/;
const NON_ZERO_DURATION = /^(?!0s$)(\d+h \d+m|\d+m \d+s|\d+s)$/;
const NON_ZERO_READING_TIME = /Reading time: ([1-9]\d* s|\d+ min|\d+ h)/;

const createPdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let pageNumber = 1; pageNumber <= PAGE_COUNT; pageNumber += 1) {
    const page = pdf.addPage([612, 792]);
    page.drawText(`${PAGE_TEXT} ${pageNumber}`, {
      x: 60,
      y: 700,
      size: 24,
      font,
    });
  }
  return await pdf.save();
};

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// macOS WebKit moves Tab between text fields only unless Alt is held.
const tabKeyFor = (browserName: string): string =>
  browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";

// Presses Tab until `target` has focus, as a viewer without a mouse would.
const tabTo = async (
  page: Page,
  target: Locator,
  tabKey: string,
): Promise<void> => {
  for (let presses = 0; presses < MAX_TAB_PRESSES; presses += 1) {
    if (
      await target.evaluate((element) => element === document.activeElement)
    ) {
      return;
    }
    await page.keyboard.press(tabKey);
  }
  await expect(target).toBeFocused();
};

const readEventPayload = (request: Request): Record<string, unknown> | null => {
  try {
    const data: unknown = request.postDataJSON();
    return data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

// The first report of reading time on `documentId`, as the server answered it.
const waitForReadingReport = (
  page: Page,
  documentId: string,
): Promise<Response> => {
  const report = page.waitForResponse(
    (response) => {
      const request = response.request();
      if (request.method() !== "POST") return false;
      if (new URL(request.url()).pathname !== "/api/public/events") {
        return false;
      }
      const payload = readEventPayload(request);
      return (
        payload?.event === "page_view" &&
        payload.documentId === documentId &&
        typeof payload.durationMs === "number" &&
        payload.durationMs > 0
      );
    },
    { timeout: 60_000 },
  );
  // If a step fails before the report is awaited, closing the page rejects
  // this wait; that must not surface as a second, stray error.
  report.catch(() => undefined);
  return report;
};

// The server counted the report: no bot or access skip.
const expectCountedReport = async (response: Response): Promise<void> => {
  expect(response.status()).toBe(200);
  const body: unknown = await response.json();
  expect(body).toMatchObject({ success: true });
  expect(body).not.toHaveProperty("skippedReason");
};

const expectPdfReady = async (page: Page): Promise<void> => {
  const ready = page.locator('[data-dk-pdf-state="ready"]');
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(ready.or(retry)).toBeVisible({ timeout: 45_000 });
  if (await retry.isVisible().catch(() => false)) {
    await retry.click();
  }
  await expect(ready).toBeVisible({ timeout: 45_000 });
  // The first page's text is on the page, not only its picture.
  await expect(page.getByText(`${PAGE_TEXT} 1`, { exact: true })).toBeAttached({
    timeout: 30_000,
  });
};

const newViewerPage = async (
  browser: Browser,
  options: { browserName: string; baseURL: string | undefined },
): Promise<{ context: BrowserContext; page: Page }> => {
  // A fresh context on the project's device: no owner session, no cookies.
  const context = await browser.newContext();
  await seedDeniedAnalyticsConsentCookie(context);
  // WebKit drops the app's `Secure` cookies on the http test server (DK-56).
  await keepSecureCookiesOnHttp(context, options);
  return { context, page: await context.newPage() };
};

// Email step, then code step, each checked by axe, with the keyboard only.
const passEmailGateByKeyboard = async (
  page: Page,
  args: { email: string; tabKey: string; label: string },
): Promise<void> => {
  // Found by its accessible name, so a gate field without a label fails here.
  const emailInput = page.getByRole("textbox", {
    name: copy.common.emailAddressLabel,
    exact: true,
  });
  await expect(emailInput).toBeVisible({ timeout: 45_000 });
  await expectNoA11yViolations(page, `the ${args.label} email gate`);

  await tabTo(page, emailInput, args.tabKey);
  await page.keyboard.type(args.email);
  const sendCode = page.getByRole("button", {
    name: copy.common.sendCode,
    exact: true,
  });
  await expect(sendCode).toBeEnabled();
  const baselineMessageId = await getNewestMailpitMessageId({
    to: args.email,
    subjectIncludes: OTP_SUBJECT,
  });
  const sinceMs = Date.now();
  await page.keyboard.press(args.tabKey);
  await expect(sendCode).toBeFocused();
  await page.keyboard.press("Enter");

  const codeInput = page.getByRole("textbox", {
    name: copy.common.verificationCodeLabel,
    exact: true,
  });
  await expect(codeInput).toBeVisible({ timeout: 30_000 });
  await expectNoA11yViolations(page, `the ${args.label} code step`);
  const code = await waitForOtpCode({
    to: args.email,
    sinceMs,
    subjectIncludes: OTP_SUBJECT,
    baselineMessageId,
  });

  await tabTo(page, codeInput, args.tabKey);
  await page.keyboard.type(code);
  const verify = page.getByRole("button", {
    name: copy.common.verify,
    exact: true,
  });
  await expect(verify).toBeEnabled();
  await page.keyboard.press(args.tabKey);
  await expect(verify).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(codeInput).toBeHidden({ timeout: 30_000 });
};

// A metric card's value, found from the card's label.
const metricValue = (page: Page, label: string): Locator =>
  page
    .locator("p.dk-nocturne-kicker", {
      hasText: new RegExp(`^${escapeRegExp(label)}$`),
    })
    .locator(
      "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' dk-nocturne-surface ')][1]",
    )
    .locator("p.tabular-nums");

const waitForAlert = async (
  ownerEmail: string,
  link: LinkRow,
): Promise<MailpitMessage> => {
  const [alert] = await waitForMailpitMessages({
    to: ownerEmail,
    contentIncludes: link.name,
    timeoutMs: ALERT_TIMEOUT_MS,
  });
  return alert;
};

// The visit's only alert job has finished, so no other alert is on its way,
// and exactly one alert arrived.
const expectOneAlert = async (
  ownerEmail: string,
  link: LinkRow,
): Promise<void> => {
  expect(Object.values(await waitForFinishedViewAlertJobs(link.id))).toEqual([
    "sent",
  ]);
  expect(
    await findMailpitMessages({ to: ownerEmail, contentIncludes: link.name }),
  ).toHaveLength(1);
};

test.describe("The core promise on desktop, phone and WebKit @promise-flow", () => {
  let ownerContext: BrowserContext | undefined;
  let ownerPage: Page;
  let ownerEmail: string;
  let ownerId: string;
  let workspaceId: string;
  let termsDocument: DocumentRow;
  let roomId: string;
  let roomName: string;
  let roomFile: DocumentRow;

  const storePdf = async (
    title: string,
    dataRoomId: string | null,
  ): Promise<DocumentRow> => {
    const bytes = await createPdf();
    const storagePath = `${workspaceId}/promise-core-flow/${randomUUID()}.pdf`;
    await putTestObject(
      {
        logicalBucket: dataRoomId
          ? DATA_ROOM_STORAGE_BUCKET_NAME
          : STORAGE_BUCKET_NAME,
        path: storagePath,
      },
      bytes,
    );
    return await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title,
      storagePath,
      dataRoomId,
      sizeBytes: bytes.length,
    });
  };

  // Verified emails are collected, so analytics and the alert name the viewer.
  const createGatedLink = async (
    name: string,
    target: Pick<LinkInsert, "document_id" | "data_room_id">,
  ): Promise<LinkRow> =>
    await insertLink({
      workspace_id: workspaceId,
      created_by: ownerId,
      name: uniqueName(name),
      ...target,
      email_verification: true,
      collect_email_for_analytics: true,
      email_notify: true,
      apply_watermark: false,
      screenshot_protection: false,
    });

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    // The owner works on the same device as the viewer.
    ownerContext = await browser.newContext();
    ownerPage = await ownerContext.newPage();
    const workspace = await provisionCoreWorkspace(ownerPage);
    ownerEmail = workspace.email;
    workspaceId = workspace.workspaceId;
    ownerId = await getAuthUserIdByEmail(ownerEmail);

    termsDocument = await storePdf(DOCUMENT_TITLE, null);
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Promise flow room"),
    });
    roomId = room.id;
    roomName = room.name;
    roomFile = await storePdf(ROOM_FILE_TITLE, roomId);
  });

  test.afterAll(async () => {
    await ownerContext?.close();
  });

  test("a document link: the viewer gets in by keyboard and reads, the owner sees the view and its time, and the alert arrives", async ({
    browser,
    browserName,
    baseURL,
  }) => {
    // The alert arrives up to about 90 s after the tab closes.
    test.setTimeout(360_000);
    const link = await createGatedLink("Promise document link", {
      document_id: termsDocument.id,
    });
    const viewerEmail = documentViewer.email;

    const viewer = await newViewerPage(browser, { browserName, baseURL });
    try {
      const { page } = viewer;
      await page.goto(`/d/${termsDocument.id}/${link.id}`, {
        waitUntil: "domcontentloaded",
      });
      await passEmailGateByKeyboard(page, {
        email: viewerEmail,
        tabKey: tabKeyFor(browserName),
        label: "document link",
      });
      const readingReport = waitForReadingReport(page, termsDocument.id);
      await expectPdfReady(page);
      await expectNoA11yViolations(page, "the document viewer");

      // The first report comes 10 s after the viewer opens, well inside the
      // 30 s quiet period, so it is part of the visit and its alert.
      await expectCountedReport(await readingReport);
    } finally {
      // Closing the tab ends the visit: the alert goes out once 30 s pass
      // without an event.
      await viewer.context.close();
    }

    await ownerPage.goto(`/documents/view/${termsDocument.id}/analytics`, {
      waitUntil: "domcontentloaded",
    });
    await expect(metricValue(ownerPage, "Total Views")).toHaveText("1", {
      timeout: 30_000,
    });
    await expect(metricValue(ownerPage, "Total Time")).toHaveText(
      NON_ZERO_CLOCK,
    );
    await expect(
      ownerPage.locator("details > summary").filter({ hasText: viewerEmail }),
    ).toBeVisible();

    const alert = await waitForAlert(ownerEmail, link);
    expect(alert.subject).toBe(`${viewerEmail} viewed ${DOCUMENT_TITLE}`);
    expect(alert.content).toContain(`Who: ${viewerEmail}`);
    expect(alert.content).toContain(`File: ${DOCUMENT_TITLE}`);
    expect(alert.content).toContain(`Link: ${link.name}`);
    expect(alert.content).toMatch(NON_ZERO_READING_TIME);
    await expectOneAlert(ownerEmail, link);
  });

  test("a room link: the viewer gets in by keyboard and reads a file, the owner sees the view and its time, and the alert arrives", async ({
    browser,
    browserName,
    baseURL,
  }) => {
    // The alert arrives up to about 90 s after the tab closes.
    test.setTimeout(360_000);
    const link = await createGatedLink("Promise room link", {
      data_room_id: roomId,
    });
    const viewerEmail = roomViewer.email;

    const viewer = await newViewerPage(browser, { browserName, baseURL });
    try {
      const { page } = viewer;
      await page.goto(`/r/${roomId}/${link.id}`, {
        waitUntil: "domcontentloaded",
      });
      await passEmailGateByKeyboard(page, {
        email: viewerEmail,
        tabKey: tabKeyFor(browserName),
        label: "room link",
      });
      // Only the list for this screen size is shown, so one link matches: the
      // "View <file>" button on a desktop, and on a phone the row, named by
      // the file name and size it shows.
      const fileLink = page.getByRole("link", { name: ROOM_FILE_TITLE });
      await expect(fileLink).toBeVisible({ timeout: 45_000 });
      // The room page sends one event when it opens and none after it, so the
      // file must open within the 30 s quiet period (this scan takes a few
      // seconds) or the room visit's alert goes out before the file is in it.
      await expectNoA11yViolations(page, "the room");

      const readingReport = waitForReadingReport(page, roomFile.id);
      await fileLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/r/${roomId}/${link.id}/${roomFile.id}$`),
      );
      await expectPdfReady(page);
      await expectNoA11yViolations(page, "a file in the room");

      await expectCountedReport(await readingReport);
    } finally {
      await viewer.context.close();
    }

    await ownerPage.goto(`/data-rooms/${roomId}/analytics`, {
      waitUntil: "domcontentloaded",
    });
    await expect(metricValue(ownerPage, "Document views")).toHaveText("1", {
      timeout: 30_000,
    });
    await expect(metricValue(ownerPage, "Total time spent")).toHaveText(
      NON_ZERO_DURATION,
    );
    await expect(
      ownerPage
        .getByRole("region", { name: "Viewer insights" })
        .locator("details > summary")
        .filter({ hasText: viewerEmail }),
    ).toBeVisible();

    const alert = await waitForAlert(ownerEmail, link);
    expect(alert.subject).toBe(`${viewerEmail} visited ${roomName}`);
    expect(alert.content).toContain(`Who: ${viewerEmail}`);
    expect(alert.content).toContain(`Data room: ${roomName}`);
    expect(alert.content).toContain(`Link: ${link.name}`);
    expect(alert.content).toContain("Files opened:");
    expect(alert.content).toContain(`- ${ROOM_FILE_TITLE}`);
    expect(alert.content).toMatch(NON_ZERO_READING_TIME);
    await expectOneAlert(ownerEmail, link);
  });
});
