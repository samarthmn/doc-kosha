import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Response,
  type Route,
} from "@playwright/test";
import { unzipSync } from "fflate";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertLink,
  type LinkRow,
} from "./helpers/db";
import { postPublicEvent, resolvePublicDataRoomLink } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import {
  BIG_ROOM_FILE_COUNT,
  BIG_ROOM_FOLDER_COUNT,
  BIG_ROOM_TOP_LEVEL,
  addFolderRule,
  countBigRoomRows,
  seedBigRoom,
  verifyPublicDataRoomEmail,
  waitForFileViews,
  type BigRoom,
} from "./helpers/bigRoom";

// DK-14 (E7): a room of 5,000 files and 1,500 folders loads in full for the
// owner, for viewers and for analytics and ZIPs, folder rules hold past row
// 1,000, and a list that fails part-way shows an error and a retry (O6 for
// the owner, V4 for viewers), never part of the list.

const LIST_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 60_000;
const TOP_LEVEL_ROWS = BIG_ROOM_TOP_LEVEL.folders + BIG_ROOM_TOP_LEVEL.files;
const PHONE = { width: 360, height: 740 };
const O6_TEXT = "Some files couldn't load.";
const viewerCopy = getPublicMessages("en");
const V4_TEXT = viewerCopy.messages.roomListFailed;

type ListTotals = { documents: number; folders: number; failedPages: number };

const ownerRoomUrl = (room: BigRoom, ...folderIds: string[]): string =>
  [`/data-rooms/${room.roomId}/documents`, ...folderIds].join("/");

const viewerRoomUrl = (room: BigRoom, link: LinkRow): string =>
  `/r/${room.roomId}/${link.id}`;

/** The owner list's count line, e.g. "Showing 1 – 20 of 148". */
const ownerCountLine = (page: Page, total: number) =>
  page.getByText(new RegExp(`Showing\\s+1\\s+–\\s+20\\s+of\\s+${total}\\b`));

/** A request for one page of the room's documents or folders list. */
const isRoomListPage = (
  url: URL,
  roomId: string,
  table: "documents" | "folders",
): boolean =>
  url.pathname.endsWith(`/rest/v1/${table}`) &&
  url.searchParams.get("data_room_id") === `eq.${roomId}` &&
  url.searchParams.has("offset");

/**
 * Counts the rows the page receives for the room's file and folder lists,
 * from the API's own answers.
 */
const watchListPages = (
  page: Page,
  roomId: string,
): { totals: () => Promise<ListTotals> } => {
  const pages: Promise<{ table: string; rows: number; ok: boolean }>[] = [];
  const onResponse = (response: Response) => {
    if (response.request().method() !== "GET") return;
    const url = new URL(response.url());
    const table = (["documents", "folders"] as const).find((name) =>
      isRoomListPage(url, roomId, name),
    );
    if (!table) return;
    pages.push(
      response
        .json()
        .then((body: unknown) => ({
          table,
          rows: Array.isArray(body) ? body.length : 0,
          ok: response.ok(),
        }))
        .catch(() => ({ table, rows: 0, ok: false })),
    );
  };
  page.on("response", onResponse);
  return {
    totals: async () => {
      page.off("response", onResponse);
      const settled = await Promise.all(pages);
      const rowsOf = (table: string) =>
        settled
          .filter((entry) => entry.table === table && entry.ok)
          .reduce((sum, entry) => sum + entry.rows, 0);
      return {
        documents: rowsOf("documents"),
        folders: rowsOf("folders"),
        failedPages: settled.filter((entry) => !entry.ok).length,
      };
    },
  };
};

/** Answers matching requests with a server error until `stop()` is called. */
const failRequests = async (
  page: Page,
  matches: (url: URL) => boolean,
): Promise<{ count: () => number; stop: () => void }> => {
  let failing = true;
  let failures = 0;
  await page.route(matches, async (route: Route) => {
    if (!failing) {
      await route.continue();
      return;
    }
    failures += 1;
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ message: "Forced failure for DK-14" }),
    });
  });
  return {
    count: () => failures,
    stop: () => {
      failing = false;
    },
  };
};

const waitForRoomResolve = (page: Page): Promise<Response> =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/public/links/resolve" &&
      response.request().method() === "POST",
    { timeout: LIST_TIMEOUT_MS },
  );

type ResolvedRoom = {
  folders: Array<{ id: string }>;
  documents: Array<{ id: string }>;
};

const openViewer = async (
  browser: Browser,
  options: { viewport?: { width: number; height: number } } = {},
): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await browser.newContext(
    options.viewport ? { viewport: options.viewport } : {},
  );
  await seedDeniedAnalyticsConsentCookie(context);
  return { context, page: await context.newPage() };
};

/** The file paths inside a ZIP, sorted. */
const zipPaths = (body: Buffer): string[] =>
  Object.keys(unzipSync(new Uint8Array(body)))
    .filter((path) => !path.endsWith("/"))
    .sort();

test.describe("Big data rooms load in full or show an error @core", () => {
  let ownerContext: BrowserContext | undefined;
  let ownerPage: Page;
  let room: BigRoom;
  let wholeRoomLink: LinkRow;
  let folderRuleLink: LinkRow;
  let ruleViewerEmail: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(360_000);
    ownerContext = await browser.newContext();
    ownerPage = await ownerContext.newPage();
    const { email, workspaceId } = await provisionCoreWorkspace(ownerPage);
    const ownerId = await getAuthUserIdByEmail(email);

    const dataRoom = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Big room"),
    });
    room = await seedBigRoom({ workspaceId, ownerId, roomId: dataRoom.id });
    expect(await countBigRoomRows(room.roomId)).toEqual({
      folders: BIG_ROOM_FOLDER_COUNT,
      files: BIG_ROOM_FILE_COUNT,
    });

    const createLink = async (name: string): Promise<LinkRow> =>
      await insertLink({
        workspace_id: workspaceId,
        data_room_id: room.roomId,
        created_by: ownerId,
        name: uniqueName(name),
        can_download: true,
        apply_watermark: false,
        screenshot_protection: false,
      });
    wholeRoomLink = await createLink("Whole big room");
    folderRuleLink = await createLink("Folder S of the big room");
    ruleViewerEmail = uniqueEmail("big-room-viewer");
    await addFolderRule({
      workspaceId,
      linkId: folderRuleLink.id,
      folderId: room.folderS.id,
      email: ruleViewerEmail,
      ownerId,
    });
  });

  test.afterAll(async () => {
    await ownerContext?.close();
  });

  test("the owner's list holds every file and folder, down to the room's last folder", async () => {
    test.setTimeout(240_000);
    const listPages = watchListPages(ownerPage, room.roomId);
    await ownerPage.goto(ownerRoomUrl(room), { waitUntil: "domcontentloaded" });
    await expect(ownerCountLine(ownerPage, TOP_LEVEL_ROWS)).toBeVisible({
      timeout: LIST_TIMEOUT_MS,
    });
    expect(await listPages.totals()).toEqual({
      documents: BIG_ROOM_FILE_COUNT,
      folders: BIG_ROOM_FOLDER_COUNT,
      failedPages: 0,
    });

    // S, F and G are the room's last three folders; G holds its last file.
    await ownerPage.goto(
      ownerRoomUrl(room, room.folderS.id, room.folderF.id, room.folderG.id),
      { waitUntil: "domcontentloaded" },
    );
    await expect(
      ownerPage.getByRole("navigation", { name: "Breadcrumb" }),
    ).toContainText(room.folderG.name, { timeout: LIST_TIMEOUT_MS });
    await expect(
      ownerPage.getByText(room.fileInG.title).filter({ visible: true }).first(),
    ).toBeVisible();
  });

  test("a failed page shows O6 instead of part of the owner's list, and Try again loads it all", async () => {
    test.setTimeout(240_000);
    // The second page of files fails, with three more pages after it.
    const failure = await failRequests(
      ownerPage,
      (url) =>
        isRoomListPage(url, room.roomId, "documents") &&
        url.searchParams.get("offset") === "1000",
    );
    try {
      await ownerPage.goto(ownerRoomUrl(room), {
        waitUntil: "domcontentloaded",
      });
      const alert = ownerPage.getByRole("alert").filter({ hasText: O6_TEXT });
      await expect(alert).toBeVisible({ timeout: LIST_TIMEOUT_MS });
      expect(failure.count()).toBeGreaterThan(0);
      await expect(ownerPage.getByText(/Showing\s+1\s+–/)).toHaveCount(0);
      await expect(ownerPage.getByText("No documents found")).toHaveCount(0);
      await expect(
        ownerPage.getByText(room.firstFile.title).filter({ visible: true }),
      ).toHaveCount(0);

      failure.stop();
      const listPages = watchListPages(ownerPage, room.roomId);
      await alert.getByRole("button", { name: "Try again" }).click();
      await expect(ownerCountLine(ownerPage, TOP_LEVEL_ROWS)).toBeVisible({
        timeout: LIST_TIMEOUT_MS,
      });
      await expect(alert).toBeHidden();
      expect(await listPages.totals()).toEqual({
        documents: BIG_ROOM_FILE_COUNT,
        folders: BIG_ROOM_FOLDER_COUNT,
        failedPages: 0,
      });
    } finally {
      await ownerPage.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("a viewer of the whole room gets every file and folder; the room is too big to zip whole", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { context, page } = await openViewer(browser);
    try {
      const resolved = waitForRoomResolve(page);
      await page.goto(viewerRoomUrl(room, wholeRoomLink), {
        waitUntil: "domcontentloaded",
      });
      const body = (await (await resolved).json()) as ResolvedRoom;
      expect(body.folders).toHaveLength(BIG_ROOM_FOLDER_COUNT);
      expect(body.documents).toHaveLength(BIG_ROOM_FILE_COUNT);
      await expect(page.locator("main table tbody tr")).toHaveCount(
        TOP_LEVEL_ROWS,
        { timeout: LIST_TIMEOUT_MS },
      );

      await page.goto(
        `${viewerRoomUrl(room, wholeRoomLink)}/folders/${room.folderS.id}/${room.folderF.id}/${room.folderG.id}`,
        { waitUntil: "domcontentloaded" },
      );
      await expect(
        page.getByText(room.fileInG.title).filter({ visible: true }).first(),
      ).toBeVisible({ timeout: LIST_TIMEOUT_MS });

      // 5,000 files is over the ZIP limit: the whole ZIP is refused, never
      // cut short.
      const zip = await context.request.post("/api/public/links/download-zip", {
        data: {
          linkId: wholeRoomLink.id,
          dataRoomId: room.roomId,
          scope: "room",
        },
      });
      expect(zip.status()).toBe(413);
    } finally {
      await context.close();
    }
  });

  test("a viewer under folder rules opens a permitted file past row 1,000 and sees nothing outside the rules", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { context, page } = await openViewer(browser);
    try {
      await verifyPublicDataRoomEmail({
        request: context.request,
        linkId: folderRuleLink.id,
        dataRoomId: room.roomId,
        email: ruleViewerEmail,
      });
      const resolved = waitForRoomResolve(page);
      await page.goto(viewerRoomUrl(room, folderRuleLink), {
        waitUntil: "domcontentloaded",
      });
      const body = (await (await resolved).json()) as ResolvedRoom;
      expect(body.folders.map((folder) => folder.id).sort()).toEqual(
        [room.folderS.id, room.folderF.id, room.folderG.id].sort(),
      );
      expect(body.documents.map((document) => document.id).sort()).toEqual(
        [room.fileInS.id, room.fileInF.id, room.fileInG.id].sort(),
      );
      // The top level shows folder S and nothing else.
      await expect(page.locator("main table tbody tr")).toHaveCount(1, {
        timeout: LIST_TIMEOUT_MS,
      });
      await expect(
        page
          .getByRole("link", {
            name: `${viewerCopy.dataRoom.open} ${room.folderS.name}`,
            exact: true,
          })
          .filter({ visible: true })
          .first(),
      ).toBeVisible();

      // The room's last file, in its last folder, opens.
      await page.goto(
        `${viewerRoomUrl(room, folderRuleLink)}/${room.fileInG.id}`,
        {
          waitUntil: "domcontentloaded",
        },
      );
      await expect(page.locator('[data-dk-pdf-state="ready"]')).toBeVisible({
        timeout: READY_TIMEOUT_MS,
      });

      // A file outside folder S is refused.
      expect(
        await resolvePublicDataRoomLink({
          request: context.request,
          linkId: folderRuleLink.id,
          dataRoomId: room.roomId,
          documentId: room.firstFile.id,
        }),
      ).toBe(403);

      // The room ZIP and the folder ZIP hold exactly the permitted files.
      const roomZip = await context.request.post(
        "/api/public/links/download-zip",
        {
          data: {
            linkId: folderRuleLink.id,
            dataRoomId: room.roomId,
            scope: "room",
          },
        },
      );
      expect(roomZip.status()).toBe(200);
      expect(zipPaths(await roomZip.body())).toEqual(
        [
          `${room.folderS.name}/${room.fileInS.title}`,
          `${room.folderS.name}/${room.folderF.name}/${room.fileInF.title}`,
          `${room.folderS.name}/${room.folderF.name}/${room.folderG.name}/${room.fileInG.title}`,
        ].sort(),
      );
      const folderZip = await context.request.post(
        "/api/public/links/download-zip",
        {
          data: {
            linkId: folderRuleLink.id,
            dataRoomId: room.roomId,
            scope: "folder",
            folderId: room.folderF.id,
          },
        },
      );
      expect(folderZip.status()).toBe(200);
      expect(zipPaths(await folderZip.body())).toEqual(
        [
          room.fileInF.title,
          `${room.folderG.name}/${room.fileInG.title}`,
        ].sort(),
      );
    } finally {
      await context.close();
    }
  });

  test("a room list that fails shows V4 on a phone, and Try again from the keyboard loads every file", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { context, page } = await openViewer(browser, { viewport: PHONE });
    // The browser cannot make the server's own list query fail, so the first
    // resolve answers as the route does when a page of the room's lists fails
    // (that path is covered by tests/unit/paged-query.test.ts).
    let failNext = true;
    await page.route("**/api/public/links/resolve", async (route) => {
      if (!failNext) {
        await route.continue();
        return;
      }
      failNext = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: V4_TEXT,
          code: "LIST_INCOMPLETE",
          public_language: "en",
        }),
      });
    });
    try {
      await page.goto(viewerRoomUrl(room, wholeRoomLink), {
        waitUntil: "domcontentloaded",
      });
      const alert = page.getByRole("alert").filter({ hasText: V4_TEXT });
      await expect(alert).toBeVisible({ timeout: LIST_TIMEOUT_MS });
      await expect(page.locator("main table tbody tr")).toHaveCount(0);
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow, "V4 fits a 360 px phone").toBeLessThanOrEqual(0);

      const retry = alert.getByRole("button", {
        name: viewerCopy.messages.tryAgain,
      });
      await retry.focus();
      await expect(retry).toBeFocused();
      const resolved = waitForRoomResolve(page);
      await page.keyboard.press("Enter");
      const body = (await (await resolved).json()) as ResolvedRoom;
      expect(body.folders).toHaveLength(BIG_ROOM_FOLDER_COUNT);
      expect(body.documents).toHaveLength(BIG_ROOM_FILE_COUNT);
      await expect(alert).toBeHidden({ timeout: LIST_TIMEOUT_MS });
      await expect(
        page
          .getByRole("link", {
            name: `${viewerCopy.dataRoom.open} ${room.folderS.name}`,
            exact: true,
          })
          .filter({ visible: true })
          .first(),
      ).toBeVisible({ timeout: LIST_TIMEOUT_MS });
    } finally {
      await context.close();
    }
  });

  test("room analytics count every file, and a failed page shows O6 until Try again", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    // A view of the room's last file, whose numbers come after row 1,000 of
    // every per-file list.
    const viewer = await browser.newContext();
    try {
      expect(
        await resolvePublicDataRoomLink({
          request: viewer.request,
          linkId: wholeRoomLink.id,
          dataRoomId: room.roomId,
          documentId: room.fileInG.id,
        }),
      ).toBe(200);
      await postPublicEvent({
        request: viewer.request,
        linkId: wholeRoomLink.id,
        documentId: room.fileInG.id,
        event: "view",
        sessionId: randomUUID(),
      });
    } finally {
      await viewer.close();
    }
    await waitForFileViews(room.fileInG.id);

    // The second page of per-file numbers fails until Try again.
    const failure = await failRequests(
      ownerPage,
      (url) =>
        url.pathname.endsWith("/rest/v1/rpc/get_documents_metrics_v2") &&
        url.searchParams.get("offset") === "1000",
    );
    try {
      await ownerPage.goto(`/data-rooms/${room.roomId}/analytics`, {
        waitUntil: "domcontentloaded",
      });
      const alert = ownerPage.getByRole("alert").filter({ hasText: O6_TEXT });
      await expect(alert).toBeVisible({ timeout: LIST_TIMEOUT_MS });
      expect(failure.count()).toBeGreaterThan(0);
      await expect(ownerPage.getByText("No analytics data")).toHaveCount(0);
      await expect(ownerPage.getByText("No document activity yet")).toHaveCount(
        0,
      );

      failure.stop();
      await alert.getByRole("button", { name: "Try again" }).click();
      const rows = ownerPage.locator(
        '[data-guide="data-room-analytics-documents"] tbody > tr',
      );
      await expect(rows).toHaveCount(BIG_ROOM_FILE_COUNT, {
        timeout: LIST_TIMEOUT_MS,
      });
      await expect(alert).toBeHidden();
      const lastFileViews = rows
        .filter({ hasText: room.fileInG.title })
        .locator("td")
        .nth(1);
      await expect(lastFileViews).toHaveText(/^[1-9]\d*$/);
    } finally {
      await ownerPage.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("the owner's ZIPs hold every file in scope, and a room too big to zip is refused whole", async () => {
    test.setTimeout(180_000);
    const folderZip = await ownerPage.request.post(
      "/api/data-rooms/download-zip",
      {
        data: {
          dataRoomId: room.roomId,
          scope: "folder",
          folderId: room.folderS.id,
        },
      },
    );
    expect(folderZip.status()).toBe(200);
    expect(zipPaths(await folderZip.body())).toEqual(
      [
        room.fileInS.title,
        `${room.folderF.name}/${room.fileInF.title}`,
        `${room.folderF.name}/${room.folderG.name}/${room.fileInG.title}`,
      ].sort(),
    );

    const roomZip = await ownerPage.request.post(
      "/api/data-rooms/download-zip",
      { data: { dataRoomId: room.roomId, scope: "room" } },
    );
    expect(roomZip.status()).toBe(413);
  });
});
