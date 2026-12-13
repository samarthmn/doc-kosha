import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { Database } from "../../src/types/generated/supabase";
import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import {
  PUBLIC_LANGUAGE_VALUES,
  type PublicLanguage,
} from "../../src/modules/public-links/types";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  insertWatermark,
  setDocumentConversionFailure,
  upsertFreeWorkspaceSubscription,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import { findEnglish } from "./helpers/englishScan";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// DK-17 (decision 22, Q23, Q24): a viewer who can't see a file is told so
// and asked to contact the sender (V1). A no-download link never mentions or
// offers a download, and a watermark link never releases the unmarked
// original. Only a link that allows downloads and needs no watermark offers
// the original (V2). The owner sees O7: "Preview failed", then a plain reason
// and next step, never the raw code.

const READY_TIMEOUT_MS = 60_000;
/** How long the page is watched for more requests once the message shows. */
const SETTLE_MS = 2_000;
const WINDOW = { width: 1280, height: 800 };
const PHONE = { width: 360, height: 740 };
const FILE_ROUTE = "/api/public/links/file";
const DOWNLOAD_ROUTE = "/api/public/links/download";
// Bytes that neither the engine, pdf.js nor a media decoder can read.
const DAMAGED_BYTES = Buffer.from(
  "DK17 damaged on purpose: this is not a real file.\n",
  "utf8",
);
const DOCX_TITLE = "dk17-damaged.docx";
const PDF_TITLE = "dk17-damaged.pdf";
const AUDIO_TITLE = "dk17-damaged.mp3";
const ROOM_DOCX_TITLE = "dk17-room-damaged.docx";
const FEATURE_DOCX_TITLE = "dk17-office-feature.docx";
const RAW_CODES = ["malformed_container", "unsupported_feature"] as const;

type Reason = { reason: string; nextStep: string };
// The owner's copy (the spec's failure-reason table).
const DAMAGED: Reason = {
  reason: "The file is damaged.",
  nextStep: "Save it again from the app that made it and upload the new copy.",
};
const NOT_DRAWN: Reason = {
  reason: "The file uses something DocKosha can't draw yet.",
  nextStep: "Save it as a PDF and upload that.",
};
const FREE_OFFICE: Reason = {
  reason: "Free workspaces can't convert Office files.",
  nextStep: "Upload a PDF, or move to a paid plan to convert Office files.",
};

type LinkInsert = Database["public"]["Tables"]["links"]["Insert"];
type LinkKind = "noDownload" | "watermark" | "download";
const LINK_KINDS: readonly LinkKind[] = ["noDownload", "watermark", "download"];
/** What each link shows when its file can't be shown. */
const EXPECTED: Record<LinkKind, "V1" | "V2"> = {
  noDownload: "V1",
  watermark: "V1",
  download: "V2",
};

type DamagedFile = "docx" | "pdf" | "audio";

type Fixtures = {
  ownerPage: Page;
  workspaceId: string;
  roomId: string;
  files: Record<DamagedFile, DocumentRow>;
  featureDocx: DocumentRow;
  links: Record<DamagedFile, Record<LinkKind, LinkRow>>;
  languageLinks: Record<
    PublicLanguage,
    { noDownload: LinkRow; download: LinkRow }
  >;
};

type Traffic = {
  /** Every request for the file itself, in order. */
  fileRequests: string[];
  fileResponses: Array<{ url: string; status: number }>;
  downloadRequests: string[];
};

const recordTraffic = (page: Page): Traffic => {
  const traffic: Traffic = {
    fileRequests: [],
    fileResponses: [],
    downloadRequests: [],
  };
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes(FILE_ROUTE)) traffic.fileRequests.push(url);
    if (url.includes(DOWNLOAD_ROUTE)) traffic.downloadRequests.push(url);
  });
  page.on("response", (response) => {
    if (response.url().includes(FILE_ROUTE)) {
      traffic.fileResponses.push({
        url: response.url(),
        status: response.status(),
      });
    }
  });
  return traffic;
};

const openLink = async (
  browser: Browser,
  document: DocumentRow,
  link: LinkRow,
  viewport: { width: number; height: number } = WINDOW,
): Promise<{ context: BrowserContext; page: Page; traffic: Traffic }> => {
  const context = await browser.newContext({ viewport });
  await seedDeniedAnalyticsConsentCookie(context);
  const page = await context.newPage();
  const traffic = recordTraffic(page);
  await page.goto(`/d/${document.id}/${link.id}`, {
    waitUntil: "domcontentloaded",
  });
  return { context, page, traffic };
};

const fallbackOf = (page: Page): Locator =>
  page.locator("[data-dk-preview-fallback]");

/** V1: the sender is the way out, and nothing offers a download. */
const expectV1 = async (
  page: Page,
  language: PublicLanguage = "en",
): Promise<void> => {
  const { messages } = getPublicMessages(language);
  const fallback = fallbackOf(page);
  await expect(fallback).toBeVisible({ timeout: READY_TIMEOUT_MS });
  await expect(fallback).toHaveAttribute(
    "data-dk-preview-fallback",
    "contact_sender",
  );
  await expect(fallback).toHaveText(messages.previewFailed);
  await expect(
    page.getByRole("link", { name: messages.downloadFile }),
  ).toHaveCount(0);
  await expect(page.locator("a[download]")).toHaveCount(0);
};

/** V2: the original is offered with the Download file button. */
const expectV2 = async (
  page: Page,
  language: PublicLanguage = "en",
): Promise<void> => {
  const { messages } = getPublicMessages(language);
  const fallback = fallbackOf(page);
  await expect(fallback).toBeVisible({ timeout: READY_TIMEOUT_MS });
  await expect(fallback).toHaveAttribute(
    "data-dk-preview-fallback",
    "offer_download",
  );
  await expect(
    fallback.getByText(messages.previewFailedCanDownload),
  ).toBeVisible();
  const download = fallback.getByRole("link", { name: messages.downloadFile });
  await expect(download).toBeVisible();
  await expect(download).toHaveAttribute("download", "");
  await expect(download).toHaveAttribute(
    "href",
    /^\/api\/public\/links\/file\?/,
  );
};

const expectFallback = async (
  page: Page,
  kind: LinkKind,
  language: PublicLanguage = "en",
): Promise<void> => {
  if (EXPECTED[kind] === "V1") await expectV1(page, language);
  else await expectV2(page, language);
};

/** Once the message shows, the page asks for the file no more. */
const expectNoLaterFileRequests = async (
  page: Page,
  traffic: Traffic,
  label: string,
): Promise<void> => {
  const seen = traffic.fileRequests.length;
  await page.waitForTimeout(SETTLE_MS);
  expect(traffic.fileRequests, label).toHaveLength(seen);
  expect(traffic.downloadRequests, label).toEqual([]);
};

const expectWithinPhone = async (
  locator: Locator,
  label: string,
): Promise<void> => {
  const bounds = await locator.boundingBox();
  expect(bounds, label).not.toBeNull();
  if (!bounds) return;
  expect(bounds.x, label).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width, label).toBeLessThanOrEqual(PHONE.width);
};

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A file in the owner's list: the desktop row or the phone card. */
const fileRow = (page: Page, title: string): Locator =>
  page.getByRole("button", { name: `Open ${title}`, exact: true });

/** O7's mark on a file-list row. */
const markOf = (row: Locator): Locator =>
  row.locator("[data-dk-preview-failed]");

/**
 * O7 on a file-list row: "Preview failed" as text, then the reason and the
 * next step, and screen readers hear it with the row.
 */
const expectO7 = async (row: Locator, expected: Reason): Promise<void> => {
  await expect(row).toBeVisible({ timeout: READY_TIMEOUT_MS });
  const mark = markOf(row);
  await expect(mark).toBeVisible();
  await expect(mark).toContainText("Preview failed");
  await expect(mark).toContainText(expected.reason, {
    timeout: READY_TIMEOUT_MS,
  });
  await expect(mark).toContainText(expected.nextStep);
  await expect(row).toHaveAccessibleDescription(
    new RegExp(
      `Preview failed.*${escapeRegExp(expected.reason)}.*${escapeRegExp(expected.nextStep)}`,
    ),
  );
};

const expectNoRawCodes = async (page: Page): Promise<void> => {
  for (const code of RAW_CODES) {
    await expect(page.getByText(code)).toHaveCount(0);
  }
};

test.describe("Honest failed previews @core", () => {
  let setupContext: BrowserContext | undefined;
  let fixtures: Fixtures;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    setupContext = await browser.newContext({ viewport: WINDOW });
    const ownerPage = await setupContext.newPage();
    const { email, workspaceId } = await provisionCoreWorkspace(ownerPage);
    const ownerId = await getAuthUserIdByEmail(email);
    const watermarkId = await insertWatermark(workspaceId, {
      text: "DK17 MARK",
    });
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Failed previews room"),
    });

    const putDamaged = async (
      title: string,
      fileType: string,
      dataRoomId: string | null = null,
    ): Promise<DocumentRow> => {
      const storagePath = `${workspaceId}/failed-preview/${Date.now()}-${title}`;
      await putTestObject(
        {
          logicalBucket: dataRoomId
            ? DATA_ROOM_STORAGE_BUCKET_NAME
            : STORAGE_BUCKET_NAME,
          path: storagePath,
        },
        DAMAGED_BYTES,
      );
      return await insertDocumentFixture({
        workspaceId,
        createdBy: ownerId,
        title,
        fileType,
        storagePath,
        dataRoomId,
        sizeBytes: DAMAGED_BYTES.length,
      });
    };

    // A damaged DOCX fails conversion; the engine calls it malformed.
    const docx = await putDamaged(DOCX_TITLE, "docx");
    await setDocumentConversionFailure({
      documentId: docx.id,
      workspaceId,
      failureCode: "malformed_container",
    });
    const roomDocx = await putDamaged(ROOM_DOCX_TITLE, "docx", room.id);
    await setDocumentConversionFailure({
      documentId: roomDocx.id,
      workspaceId,
      failureCode: "malformed_container",
    });
    // What the processing runner stores when the Free plan stops an Office
    // conversion. A Free workspace can't upload Office files, so this one
    // stands for a file uploaded before the workspace moved to Free.
    const featureDocx = await putDamaged(FEATURE_DOCX_TITLE, "docx");
    await setDocumentConversionFailure({
      documentId: featureDocx.id,
      workspaceId,
      failureCode: "unsupported_feature",
    });
    // A damaged PDF and audio file stay "completed": the viewer finds out.
    const pdf = await putDamaged(PDF_TITLE, "pdf");
    const audio = await putDamaged(AUDIO_TITLE, "mp3");

    const createLink = async (
      name: string,
      overrides: Partial<LinkInsert>,
    ): Promise<LinkRow> =>
      await insertLink({
        workspace_id: workspaceId,
        created_by: ownerId,
        name: uniqueName(name),
        email_verification: false,
        screenshot_protection: false,
        can_download: false,
        apply_watermark: false,
        ...overrides,
      });
    const settings: Record<LinkKind, Partial<LinkInsert>> = {
      noDownload: { can_download: false, apply_watermark: false },
      // Downloads are allowed, so only the watermark holds the original back.
      watermark: {
        can_download: true,
        apply_watermark: true,
        watermark_id: watermarkId,
      },
      download: { can_download: true, apply_watermark: false },
    };
    const linksFor = async (
      document: DocumentRow,
    ): Promise<Record<LinkKind, LinkRow>> => {
      const links = {} as Record<LinkKind, LinkRow>;
      for (const kind of LINK_KINDS) {
        links[kind] = await createLink(`DK17 ${kind}`, {
          document_id: document.id,
          ...settings[kind],
        });
      }
      return links;
    };

    const languageLinks = {} as Fixtures["languageLinks"];
    for (const language of PUBLIC_LANGUAGE_VALUES) {
      languageLinks[language] = {
        noDownload: await createLink(`DK17 ${language} no download`, {
          document_id: docx.id,
          public_language_override: language,
          ...settings.noDownload,
        }),
        download: await createLink(`DK17 ${language} download`, {
          document_id: docx.id,
          public_language_override: language,
          ...settings.download,
        }),
      };
    }

    fixtures = {
      ownerPage,
      workspaceId,
      roomId: room.id,
      files: { docx, pdf, audio },
      featureDocx,
      links: {
        docx: await linksFor(docx),
        pdf: await linksFor(pdf),
        audio: await linksFor(audio),
      },
      languageLinks,
    };
  });

  test.afterAll(async () => {
    await setupContext?.close();
  });

  test("a damaged DOCX shows V1 on no-download and watermark links and V2 where downloads are allowed", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    for (const kind of LINK_KINDS) {
      const { context, page, traffic } = await openLink(
        browser,
        fixtures.files.docx,
        fixtures.links.docx[kind],
      );
      try {
        await expectFallback(page, kind);
        await expectNoLaterFileRequests(page, traffic, kind);
        if (EXPECTED[kind] === "V1") {
          // The original is never asked for, not even to look at it.
          expect(traffic.fileRequests, kind).toEqual([]);
        }
        // The old dead ends are gone.
        await expect(page.getByText("Processing failed.")).toHaveCount(0);
        await expect(
          page.getByText("Secure preview temporarily unavailable."),
        ).toHaveCount(0);
      } finally {
        await context.close();
      }
    }
  });

  test("a damaged PDF shows V1, V1 and V2 and is not asked for again once it fails", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    for (const kind of LINK_KINDS) {
      const { context, page, traffic } = await openLink(
        browser,
        fixtures.files.pdf,
        fixtures.links.pdf[kind],
      );
      try {
        await expectFallback(page, kind);
        await expectNoLaterFileRequests(page, traffic, kind);
        if (kind === "watermark") {
          // The route can't mark the damaged file, so no file is ever sent.
          expect(traffic.fileResponses.length).toBeGreaterThan(0);
          for (const response of traffic.fileResponses) {
            expect(response.status, response.url).toBeGreaterThanOrEqual(400);
          }
        }
      } finally {
        await context.close();
      }
    }
  });

  test("an audio file that can't play follows the same rule", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    for (const kind of LINK_KINDS) {
      const { context, page, traffic } = await openLink(
        browser,
        fixtures.files.audio,
        fixtures.links.audio[kind],
      );
      try {
        await expectFallback(page, kind);
        await expect(page.locator("audio")).toHaveCount(0);
        await expectNoLaterFileRequests(page, traffic, kind);
      } finally {
        await context.close();
      }
    }
  });

  test("V1 and V2 speak the link's language and fit a 360 px phone", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    for (const language of PUBLIC_LANGUAGE_VALUES) {
      for (const kind of ["noDownload", "download"] as const) {
        const label = `${language} ${kind}`;
        const { context, page } = await openLink(
          browser,
          fixtures.files.docx,
          fixtures.languageLinks[language][kind],
          PHONE,
        );
        try {
          await expectFallback(page, kind, language);
          await expect(page.locator("html")).toHaveAttribute("lang", language);
          const fallback = fallbackOf(page);
          if (language !== "en") {
            const text = await fallback.innerText();
            expect(
              findEnglish([{ source: label, text }], language),
              label,
            ).toEqual([]);
          }
          // The message wraps inside its box and the box fits the phone.
          const box = await fallback.evaluate((element) => ({
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
          }));
          expect(box.scrollWidth, label).toBeLessThanOrEqual(box.clientWidth);
          await expectWithinPhone(fallback, label);
          if (kind === "download") {
            const { messages } = getPublicMessages(language);
            await expectWithinPhone(
              fallback.getByRole("link", { name: messages.downloadFile }),
              `${label} button`,
            );
          }
        } finally {
          await context.close();
        }
      }
    }
  });

  test("the owner sees O7 with the reason in the file list, the room, the viewer and the details", async () => {
    test.setTimeout(180_000);
    const page = fixtures.ownerPage;
    await page.setViewportSize(WINDOW);
    await page.goto("/documents", { waitUntil: "domcontentloaded" });
    await expectO7(fileRow(page, DOCX_TITLE), DAMAGED);
    // A paid workspace's unsupported_feature file is about the file, not
    // the plan.
    await expectO7(fileRow(page, FEATURE_DOCX_TITLE), NOT_DRAWN);
    await expect(markOf(fileRow(page, FEATURE_DOCX_TITLE))).not.toContainText(
      /plan/i,
    );
    // Files whose preview did not fail carry no mark.
    for (const title of [PDF_TITLE, AUDIO_TITLE]) {
      await expect(fileRow(page, title)).toBeVisible();
      await expect(markOf(fileRow(page, title))).toHaveCount(0);
    }
    await expectNoRawCodes(page);

    // The phone card carries the same mark.
    await page.setViewportSize(PHONE);
    await expectO7(fileRow(page, DOCX_TITLE), DAMAGED);
    await expectWithinPhone(
      markOf(fileRow(page, DOCX_TITLE)),
      "owner phone card",
    );
    await page.setViewportSize(WINDOW);

    // The room's file list.
    await page.goto(`/data-rooms/${fixtures.roomId}/documents`, {
      waitUntil: "domcontentloaded",
    });
    await expectO7(fileRow(page, ROOM_DOCX_TITLE), DAMAGED);
    await expectNoRawCodes(page);

    // The owner's viewer keeps its English text and adds O7, and so do the
    // document details.
    await page.goto(`/documents/view/${fixtures.files.docx.id}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByText("Processing failed.")).toBeVisible({
      timeout: READY_TIMEOUT_MS,
    });
    for (const o7 of [
      page.locator('[role="status"][data-dk-conversion-failure]'),
      page.locator("dd[data-dk-conversion-failure]"),
    ]) {
      await expect(o7).toBeVisible({ timeout: READY_TIMEOUT_MS });
      await expect(o7).toContainText("Preview failed");
      await expect(o7).toContainText(DAMAGED.reason);
      await expect(o7).toContainText(DAMAGED.nextStep);
    }
    await expectNoRawCodes(page);
  });

  // Last: it moves the workspace to the Free plan.
  test("a Free workspace's Office file names the paid plan next to the PDF way out", async () => {
    test.setTimeout(180_000);
    const page = fixtures.ownerPage;
    await upsertFreeWorkspaceSubscription(fixtures.workspaceId);
    await page.setViewportSize(WINDOW);
    await page.goto("/documents", { waitUntil: "domcontentloaded" });
    await expectO7(fileRow(page, FEATURE_DOCX_TITLE), FREE_OFFICE);
    // A damaged file's reason stays about the file.
    await expectO7(fileRow(page, DOCX_TITLE), DAMAGED);
    await expect(markOf(fileRow(page, DOCX_TITLE))).not.toContainText(/plan/i);

    await page.goto(`/documents/view/${fixtures.featureDocx.id}`, {
      waitUntil: "domcontentloaded",
    });
    const notice = page.locator('[role="status"][data-dk-conversion-failure]');
    await expect(notice).toContainText(FREE_OFFICE.reason, {
      timeout: READY_TIMEOUT_MS,
    });
    await expect(notice).toContainText(FREE_OFFICE.nextStep);
    await expectNoRawCodes(page);
  });
});
