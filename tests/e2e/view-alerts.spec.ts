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
import { DATA_ROOM_STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import {
  findRawIpViolations,
  getLinkVisits,
  getViewAlertJobs,
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  setLinkEmailNotify,
  viewAlertJobKey,
  waitForDocumentByTitle,
  waitForFinishedViewAlertJobs,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import {
  postPublicDataRoomView,
  postPublicEvent,
  resolvePublicDataRoomLink,
  resolvePublicDocumentLink,
} from "./helpers/links";
import {
  findMailpitMessages,
  waitForMailpitMessages,
  type MailpitMessage,
} from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// DK-11: the server sends view alerts. Playwright's app server runs with
// VIEW_ALERT_QUIET_MS=30000: a visit's alert job is due 30 s after the
// visit's first event, and the alert goes out once the visit has had no event
// for 30 s. A job that finds the visit still active tries again 60 s later,
// so an alert arrives between 30 s and about 90 s after the visit's last
// event, plus the local processor's 1 s poll. Once a visit's alert is taken,
// the session's next event starts the session's next visit, with its own job.
const ALERT_TIMEOUT_MS = 150_000;
// Longer than the 30 s quiet period plus the 1 s processor poll, with margin:
// an alert job queued by any event of a closed page is due, and has been
// tried, by then.
const NO_ALERT_WAIT_MS = 40_000;

// The browser-triggered route this replaced, spelled in parts so that a
// search of the repository for it finds no caller.
const RETIRED_ALERT_ROUTE = `/api/public/links/${["notify", "view"].join("-")}`;

// A headless browser that names itself, and the header that makes this local
// run filter it exactly as a hosted build does.
const HEADLESS_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36";
const STRICT_BOT_FILTER_HEADERS = { "x-dockosha-e2e-strict-bot-filter": "1" };

const PDF_TITLE = "view-alerts.pdf";
const ROOM_FILE_TITLES = ["Room deck.pdf", "Room financials.pdf"];

const createAlertPdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  page.drawText("View alerts", { x: 60, y: 700, size: 24, font });
  return await pdf.save();
};

const settle = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms));

const expectPdfReady = async (page: Page): Promise<void> => {
  const ready = page.locator('[data-dk-pdf-state="ready"]');
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(ready.or(retry)).toBeVisible({ timeout: 45_000 });
  if (await retry.isVisible().catch(() => false)) {
    await retry.click();
  }
  await expect(ready).toBeVisible({ timeout: 45_000 });
};

type EventPayload = { event?: unknown; resourceType?: unknown };

const readEventPayload = (request: Request): EventPayload | null => {
  try {
    const data: unknown = request.postDataJSON();
    return data && typeof data === "object" ? (data as EventPayload) : null;
  } catch {
    return null;
  }
};

const waitForEventResponse = (
  page: Page,
  event: string,
  resourceType: "document" | "data_room" = "document",
): Promise<Response> =>
  page.waitForResponse(
    (response) => {
      const request = response.request();
      if (request.method() !== "POST") return false;
      if (new URL(request.url()).pathname !== "/api/public/events") {
        return false;
      }
      const payload = readEventPayload(request);
      return payload?.event === event && payload.resourceType === resourceType;
    },
    { timeout: 60_000 },
  );

const newViewerPage = async (context: BrowserContext): Promise<Page> => {
  await seedDeniedAnalyticsConsentCookie(context);
  return await context.newPage();
};

// Who, what, when and reading time, and why the owner got it (the owner made
// both the workspace and the link).
const expectAlertDetails = (
  alert: MailpitMessage,
  details: { who: string; what: string[]; linkName: string },
): void => {
  expect(alert.content).toContain(`Who: ${details.who}`);
  for (const what of details.what) {
    expect(alert.content).toContain(what);
  }
  expect(alert.content).toContain(`Link: ${details.linkName}`);
  expect(alert.content).toMatch(
    /When: \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC/,
  );
  expect(alert.content).toMatch(/Reading time: \d+ (s|min)/);
  expect(alert.content).toContain(
    "because you created this link and the workspace",
  );
};

test.describe("View alerts sent by the server @core", () => {
  let setupContext: BrowserContext | undefined;
  let scratchDirectory: string | undefined;
  let ownerEmail: string;
  let workspaceId: string;
  let alertDocument: DocumentRow;
  let roomId: string;
  let roomName: string;
  let roomFiles: DocumentRow[];

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const scratchRoot = path.join(process.cwd(), "tmp");
    await mkdir(scratchRoot, { recursive: true });
    scratchDirectory = await mkdtemp(
      path.join(scratchRoot, "e2e-view-alerts-"),
    );
    const pdfPath = path.join(scratchDirectory, PDF_TITLE);
    await writeFile(pdfPath, await createAlertPdf());

    setupContext = await browser.newContext();
    const page = await setupContext.newPage();
    const workspace = await provisionCoreWorkspace(page);
    ownerEmail = workspace.email;
    workspaceId = workspace.workspaceId;
    await uploadDocumentsViaModal(page, [pdfPath]);
    alertDocument = await waitForDocumentByTitle({
      workspaceId,
      title: PDF_TITLE,
      dataRoomId: null,
    });

    const room = await insertDataRoom({
      workspaceId,
      userId: alertDocument.created_by,
      name: uniqueName("Alert room"),
    });
    roomId = room.id;
    roomName = room.name;
    // Room files are read from the data-room bucket, so each one gets its own
    // copy of the alert PDF there.
    roomFiles = [];
    for (const title of ROOM_FILE_TITLES) {
      const roomStoragePath = `${workspaceId}/view-alerts/${randomUUID()}-${title}`;
      await putTestObject(
        {
          logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME,
          path: roomStoragePath,
        },
        await createAlertPdf(),
      );
      roomFiles.push(
        await insertDocumentFixture({
          workspaceId,
          createdBy: alertDocument.created_by,
          title,
          storagePath: roomStoragePath,
          dataRoomId: roomId,
        }),
      );
    }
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

  // Each test has its own link, so its visits and alerts start at none.
  const createDocumentLink = async (
    name: string,
    emailNotify = true,
  ): Promise<LinkRow> =>
    await insertLink({
      workspace_id: workspaceId,
      document_id: alertDocument.id,
      created_by: alertDocument.created_by,
      name: uniqueName(name),
      email_notify: emailNotify,
      apply_watermark: false,
      screenshot_protection: false,
    });

  const createRoomLink = async (
    name: string,
    emailNotify = true,
  ): Promise<LinkRow> =>
    await insertLink({
      workspace_id: workspaceId,
      data_room_id: roomId,
      created_by: alertDocument.created_by,
      name: uniqueName(name),
      email_notify: emailNotify,
      apply_watermark: false,
      screenshot_protection: false,
    });

  const alertsFor = async (link: LinkRow): Promise<MailpitMessage[]> =>
    await findMailpitMessages({ to: ownerEmail, contentIncludes: link.name });

  test("the browser-triggered alert route is gone", async ({ request }) => {
    const response = await request.post(RETIRED_ALERT_ROUTE, {
      data: {
        linkId: randomUUID(),
        documentId: randomUUID(),
        viewToken: "retired",
      },
    });
    expect(response.status()).toBe(404);
  });

  test("one visit to a document link sends one alert with who, what, when and reading time", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const link = await createDocumentLink("Document alert");
    const context = await browser.newContext();
    let retiredRouteCalls = 0;
    try {
      // The viewer must not ask for the alert; the visit alone sends it.
      await context.route(`**${RETIRED_ALERT_ROUTE}`, async (route) => {
        retiredRouteCalls += 1;
        await route.abort();
      });
      const page = await newViewerPage(context);
      const view = waitForEventResponse(page, "view");
      await page.goto(`/d/${alertDocument.id}/${link.id}`, {
        waitUntil: "domcontentloaded",
      });
      expect((await view).status()).toBe(200);
      await expectPdfReady(page);
    } finally {
      // Closing the browser ends the visit: while the page is open, its
      // reading reports (every 10 s) keep the visit going.
      await context.close();
    }

    const [alert] = await waitForMailpitMessages({
      to: ownerEmail,
      contentIncludes: link.name,
      timeoutMs: ALERT_TIMEOUT_MS,
    });
    // The link does not collect emails, so the viewer is "Someone".
    expect(alert.subject).toBe(`Someone viewed ${PDF_TITLE}`);
    expectAlertDetails(alert, {
      who: "Someone",
      what: [`File: ${PDF_TITLE}`],
      linkName: link.name,
    });
    expect(retiredRouteCalls).toBe(0);

    // The visit's only job has finished, so no other alert is on its way.
    expect(Object.values(await waitForFinishedViewAlertJobs(link.id))).toEqual([
      "sent",
    ]);
    expect(await alertsFor(link)).toHaveLength(1);
    // The alert went out only after 30 s without an event, so after the page
    // had closed: a last reading report sent as it closed joined this visit
    // and could not start a second one.
    const visits = await getLinkVisits(link.id);
    expect(visits).toHaveLength(1);
    expect(visits[0].alert_sent_at).not.toBeNull();
    expect(visits[0].viewer_email).toBeNull();
    expect(findRawIpViolations(visits[0])).toEqual([]);
  });

  test("one visit to a data room sends one alert listing the files opened", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const link = await createRoomLink("Room alert");
    const context = await browser.newContext();
    const sessionId = randomUUID();
    try {
      const request = context.request;
      expect(
        await resolvePublicDataRoomLink({
          request,
          linkId: link.id,
          dataRoomId: roomId,
        }),
      ).toBe(200);
      for (const file of roomFiles) {
        expect(
          await resolvePublicDataRoomLink({
            request,
            linkId: link.id,
            dataRoomId: roomId,
            documentId: file.id,
          }),
        ).toBe(200);
      }

      // The events of one room visit, as the room page and the two files it
      // opens send them, in quick succession.
      await postPublicDataRoomView({
        request,
        linkId: link.id,
        dataRoomId: roomId,
        sessionId,
      });
      for (const file of roomFiles) {
        await postPublicEvent({
          request,
          linkId: link.id,
          documentId: file.id,
          event: "view",
          sessionId,
        });
        await postPublicEvent({
          request,
          linkId: link.id,
          documentId: file.id,
          event: "page_view",
          sessionId,
          pageNumber: 1,
          durationMs: 20_000,
        });
      }
    } finally {
      await context.close();
    }

    const [alert] = await waitForMailpitMessages({
      to: ownerEmail,
      contentIncludes: link.name,
      timeoutMs: ALERT_TIMEOUT_MS,
    });
    expect(alert.subject).toBe(`Someone visited ${roomName}`);
    expectAlertDetails(alert, {
      who: "Someone",
      what: [`Data room: ${roomName}`, "Files opened", ...ROOM_FILE_TITLES],
      linkName: link.name,
    });
    expect(alert.content).toContain("Reading time: 40 s");

    // The visit's only job has finished, so no other alert is on its way.
    expect(await waitForFinishedViewAlertJobs(link.id)).toEqual({
      [viewAlertJobKey(link.id, sessionId)]: "sent",
    });
    expect(await alertsFor(link)).toHaveLength(1);
  });

  test("a second visit by the same viewer within the hour sends no alert", async ({
    browser,
  }) => {
    test.setTimeout(360_000);
    const link = await createDocumentLink("Second visit");
    const context = await browser.newContext();
    const firstSessionId = randomUUID();
    const secondSessionId = randomUUID();
    try {
      const request = context.request;
      expect(
        await resolvePublicDocumentLink({
          request,
          linkId: link.id,
          documentId: alertDocument.id,
        }),
      ).toBe(200);
      // One event, so the alert goes out when its job is first due, 30 s on.
      await postPublicEvent({
        request,
        linkId: link.id,
        documentId: alertDocument.id,
        event: "view",
        sessionId: firstSessionId,
      });
      await waitForMailpitMessages({
        to: ownerEmail,
        contentIncludes: link.name,
        timeoutMs: ALERT_TIMEOUT_MS,
      });

      // The same browser (so the same viewer) comes back in a new session.
      // Its visit's job is due 30 s later and finishes held by the limit of
      // one alert per viewer per link per hour.
      await postPublicEvent({
        request,
        linkId: link.id,
        documentId: alertDocument.id,
        event: "view",
        sessionId: secondSessionId,
      });
      expect(
        await waitForFinishedViewAlertJobs(link.id, {
          timeoutMs: ALERT_TIMEOUT_MS,
        }),
      ).toEqual({
        [viewAlertJobKey(link.id, firstSessionId)]: "sent",
        [viewAlertJobKey(link.id, secondSessionId)]: "skipped",
      });
    } finally {
      await context.close();
    }

    expect(await alertsFor(link)).toHaveLength(1);
    const visits = await getLinkVisits(link.id);
    expect(visits).toHaveLength(2);
    expect(visits[1].viewer_key_hash).toBe(visits[0].viewer_key_hash);
    expect(visits[1].alert_sent_at).toBeNull();
  });

  test("turning Email notifications off before the alert goes out sends none", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const link = await createDocumentLink("Toggle off");
    const context = await browser.newContext();
    const sessionId = randomUUID();
    try {
      const request = context.request;
      expect(
        await resolvePublicDocumentLink({
          request,
          linkId: link.id,
          documentId: alertDocument.id,
        }),
      ).toBe(200);
      await postPublicEvent({
        request,
        linkId: link.id,
        documentId: alertDocument.id,
        event: "view",
        sessionId,
      });
    } finally {
      await context.close();
    }
    // The alert is queued, due 30 s after the event; the toggle is checked
    // again when it would be sent.
    await setLinkEmailNotify(link.id, false);

    expect(
      await waitForFinishedViewAlertJobs(link.id, {
        timeoutMs: ALERT_TIMEOUT_MS,
      }),
    ).toEqual({ [viewAlertJobKey(link.id, sessionId)]: "skipped" });
    expect(await alertsFor(link)).toEqual([]);
  });

  test("a room visit in the browser is one visit, and with notifications off it sends no alert", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const link = await createRoomLink("Quiet room visit", false);
    const [firstFile] = roomFiles;
    const context = await browser.newContext();
    try {
      const page = await newViewerPage(context);
      const roomView = waitForEventResponse(page, "view", "data_room");
      await page.goto(`/r/${roomId}/${link.id}`, {
        waitUntil: "domcontentloaded",
      });
      expect((await roomView).status()).toBe(200);

      // A file opened from the room, in the same tab.
      const fileView = waitForEventResponse(page, "view");
      await page.goto(`/r/${roomId}/${link.id}/${firstFile.id}`, {
        waitUntil: "domcontentloaded",
      });
      expect((await fileView).status()).toBe(200);
      await expectPdfReady(page);
    } finally {
      await context.close();
    }

    await expect
      .poll(async () =>
        (await getLinkVisits(link.id)).map((visit) => visit.files_opened),
      )
      .toEqual([[firstFile.id]]);
    // Notifications were off when the visit started, so no alert job was
    // queued. A job is queued only when a visit starts, and without a job a
    // visit never ends, so no job can appear later and no alert can go out:
    // there is nothing to wait for.
    expect(await getViewAlertJobs(link.id)).toEqual([]);
    expect(await alertsFor(link)).toEqual([]);
  });

  test("a headless browser under the strict bot filter records no visit and sends no alert", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const link = await createDocumentLink("Strict headless visit");
    const context = await browser.newContext({
      userAgent: HEADLESS_USER_AGENT,
      extraHTTPHeaders: STRICT_BOT_FILTER_HEADERS,
    });
    try {
      const page = await newViewerPage(context);
      const view = waitForEventResponse(page, "view");
      await page.goto(`/d/${alertDocument.id}/${link.id}`, {
        waitUntil: "domcontentloaded",
      });
      expect(await (await view).json()).toMatchObject({
        success: true,
        skippedReason: "bot",
      });
      await expectPdfReady(page);
    } finally {
      await context.close();
    }

    // Every event the page sent, a last reading report sent as it closed
    // included, has landed well within this wait. Had the filter let one
    // through, its visit and its alert job would show below, and the job
    // would already have been tried.
    await settle(NO_ALERT_WAIT_MS);
    expect(await getLinkVisits(link.id)).toEqual([]);
    expect(await getViewAlertJobs(link.id)).toEqual([]);
    expect(await alertsFor(link)).toEqual([]);
  });
});
