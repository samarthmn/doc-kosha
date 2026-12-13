import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import bcrypt from "bcryptjs";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { Database } from "../../src/types/generated/supabase";
import {
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import {
  getPublicMessages,
  type PublicMessages,
} from "../../src/modules/public-links/i18n";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import {
  insertDataRoom,
  insertDocumentFixture,
  insertFolder,
  insertLink,
  waitForDocumentByTitle,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import {
  collectPageText,
  findEnglish,
  TRANSLATED_LANGUAGES,
  type CollectedText,
  type TranslatedLanguage,
} from "./helpers/englishScan";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// DK-16: on fr, es and de links nothing in the viewer is English. Every file,
// folder, room and link this spec makes is named with digits only, so English
// on screen came from the app. The one exception is the workspace name the
// shared provisioning helper picks; it is taken out before the scan.
const PDF_TITLE = "1001.pdf";
const OFFICE_TITLE = "1002.docx";
const IMAGE_TITLE = "1003.png";
const VIDEO_TITLE = "1004.webm";
const AUDIO_TITLE = "1005.wav";
const MISSING_TITLE = "1006.pdf";
const BROKEN_VIDEO_TITLE = "1007.webm";
const ROOM_NAME = "1008";
const FOLDER_NAME = "1009";
const ROOM_FILE_TITLE = "1010.pdf";
const FOLDER_FILE_TITLE = "1011.pdf";
const PDF_WORDS = ["2026", "4417"];
const LINK_PASSWORD = "4417";
const REVIEW_DIRECTORY = path.join(process.cwd(), "tmp", "language-review");
const READY_TIMEOUT_MS = 60_000;
const PHONE = { width: 360, height: 740 };

type LinkInsert = Database["public"]["Tables"]["links"]["Insert"];

type LanguageLinks = {
  pdf: LinkRow;
  office: LinkRow;
  image: LinkRow;
  video: LinkRow;
  audio: LinkRow;
  missingFile: LinkRow;
  brokenVideo: LinkRow;
  expired: LinkRow;
  password: LinkRow;
  email: LinkRow;
  room: LinkRow;
};

type Fixtures = {
  pdf: DocumentRow;
  office: DocumentRow;
  image: DocumentRow;
  video: DocumentRow;
  audio: DocumentRow;
  missingFile: DocumentRow;
  brokenVideo: DocumentRow;
  roomId: string;
  roomFile: DocumentRow;
  links: Record<TranslatedLanguage, LanguageLinks>;
  /** Fixture text written by shared helpers, not by the viewer. */
  ignoredTexts: string[];
};

const createPdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const word of PDF_WORDS) {
    const page = pdf.addPage([612, 792]);
    page.drawText(word, { x: 72, y: 680, size: 36, font });
  }
  return await pdf.save();
};

// One second of a 440 Hz tone as 8 kHz, 16-bit mono PCM.
const createWav = (): Buffer => {
  const sampleRate = 8_000;
  const samples = sampleRate;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 8_000;
    wav.writeInt16LE(Math.round(value), 44 + index * 2);
  }
  return wav;
};

const createPng = async (page: Page): Promise<Buffer> => {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 400;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas");
    const gradient = context.createLinearGradient(0, 0, 640, 400);
    gradient.addColorStop(0, "#1d4ed8");
    gradient.addColorStop(1, "#0f766e");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 640, 400);
    return canvas.toDataURL("image/png");
  });
  return Buffer.from(dataUrl.split(",")[1] ?? "", "base64");
};

// Chromium records a canvas as WebM, and Playwright's Chromium plays it back.
// A recorded WebM has no duration, so video.js shows its live layout.
const createWebm = async (page: Page): Promise<Buffer> => {
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    canvas.style.position = "fixed";
    canvas.style.left = "-10000px";
    document.body.append(canvas);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas");
    const mimeType = [
      "video/webm;codecs=vp8",
      "video/webm;codecs=vp9",
      "video/webm",
    ].find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error("This browser cannot record WebM");

    let frame = 0;
    const draw = () => {
      frame += 1;
      context.fillStyle = `hsl(${(frame * 12) % 360} 70% 45%)`;
      context.fillRect(0, 0, canvas.width, canvas.height);
    };
    draw();
    const stream = canvas.captureStream(15);
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    const stopped = new Promise<void>((resolve) => {
      recorder.addEventListener("stop", () => resolve(), { once: true });
    });
    recorder.start(100);
    const timer = window.setInterval(draw, 66);
    await new Promise((resolve) => window.setTimeout(resolve, 2_000));
    window.clearInterval(timer);
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    canvas.remove();

    const bytes = new Uint8Array(
      await new Blob(chunks, { type: "video/webm" }).arrayBuffer(),
    );
    let binary = "";
    for (let index = 0; index < bytes.length; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary);
  });
  return Buffer.from(base64, "base64");
};

const documentUrl = (document: DocumentRow, link: LinkRow): string =>
  `/d/${document.id}/${link.id}`;

const roomUrl = (roomId: string, link: LinkRow): string =>
  `/r/${roomId}/${link.id}`;

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Any one of the given texts, as a locator pattern. */
const anyOf = (texts: string[]): RegExp =>
  new RegExp(texts.map(escapeRegExp).join("|"));

const withoutTexts = (
  texts: CollectedText[],
  ignoredTexts: readonly string[],
): CollectedText[] =>
  texts.map(({ source, text }) => ({
    source,
    text: ignoredTexts.reduce(
      (remaining, ignored) =>
        ignored ? remaining.split(ignored).join(" ") : remaining,
      text,
    ),
  }));

/**
 * Checks that the page and its `[data-dk-public-shell]` speak the link's
 * language, saves a screenshot for the language review, and fails on any
 * English text. The checks are soft, so every screen still gets its
 * screenshot and every finding is listed.
 */
const reviewState = async (
  page: Page,
  language: TranslatedLanguage,
  state: string,
  ignoredTexts: readonly string[],
): Promise<void> => {
  await expect
    .soft(page.locator("html"), `<html lang> on ${state}`)
    .toHaveAttribute("lang", language);
  await expect
    .soft(
      page.locator("[data-dk-public-shell]").first(),
      `shell lang on ${state}`,
    )
    .toHaveAttribute("lang", language);
  const directory = path.join(REVIEW_DIRECTORY, language);
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, `${state}.png`) });
  const texts = withoutTexts(await collectPageText(page), ignoredTexts);
  expect
    .soft(findEnglish(texts, language), `English on the ${language} ${state}`)
    .toEqual([]);
};

const openPage = async (
  browser: Browser,
  url: string,
  options: {
    consent?: boolean;
    viewport?: { width: number; height: number };
  } = {},
): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await browser.newContext(
    options.viewport ? { viewport: options.viewport } : {},
  );
  if (options.consent !== false) {
    await seedDeniedAnalyticsConsentCookie(context);
  }
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return { context, page };
};

const waitForPdf = async (page: Page): Promise<void> => {
  await expect(page.locator('[data-dk-pdf-state="ready"]')).toBeVisible({
    timeout: READY_TIMEOUT_MS,
  });
};

test.describe("The English scan @core", () => {
  test("flags English and passes each language's own copy", () => {
    for (const language of TRANSLATED_LANGUAGES) {
      const messages = getPublicMessages(language);
      expect(
        findEnglish(
          [{ source: "probe", text: "Loading document… Please try again." }],
          language,
        ).length,
        `${language} probe`,
      ).toBeGreaterThan(0);
      expect(
        findEnglish(
          [
            { source: "search", text: messages.viewer.pdf.search },
            { source: "cookies", text: messages.cookieBanner.title },
            { source: "room", text: messages.messages.roomListFailed },
          ],
          language,
        ),
        `${language} copy`,
      ).toEqual([]);
    }
  });
});

test.describe("Public viewers in French, Spanish and German @core", () => {
  let setupContext: BrowserContext | undefined;
  let scratchDirectory: string | undefined;
  let fixtures: Fixtures;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(360_000);
    const scratchRoot = path.join(process.cwd(), "tmp");
    await mkdir(scratchRoot, { recursive: true });
    scratchDirectory = await mkdtemp(path.join(scratchRoot, "e2e-languages-"));

    setupContext = await browser.newContext();
    const ownerPage = await setupContext.newPage();
    const { workspaceId, workspaceName } =
      await provisionCoreWorkspace(ownerPage);

    const pdfBytes = await createPdf();
    const files: [string, Uint8Array][] = [
      [PDF_TITLE, pdfBytes],
      [IMAGE_TITLE, await createPng(ownerPage)],
      [VIDEO_TITLE, await createWebm(ownerPage)],
      [AUDIO_TITLE, createWav()],
    ];
    const filePaths: string[] = [];
    for (const [name, bytes] of files) {
      const filePath = path.join(scratchDirectory, name);
      await writeFile(filePath, bytes);
      filePaths.push(filePath);
    }
    await uploadDocumentsViaModal(ownerPage, filePaths);
    const [pdf, image, video, audio] = await Promise.all(
      [PDF_TITLE, IMAGE_TITLE, VIDEO_TITLE, AUDIO_TITLE].map((title) =>
        waitForDocumentByTitle({ workspaceId, title, dataRoomId: null }),
      ),
    );
    const ownerId = pdf.created_by;

    // An Office file whose converted PDF is already stored, so the viewer
    // shows it without the conversion engine.
    const convertedPath = `${workspaceId}/viewer-languages/${OFFICE_TITLE}.pdf`;
    await putTestObject(
      { logicalBucket: CONVERTED_STORAGE_BUCKET_NAME, path: convertedPath },
      pdfBytes,
    );
    const office = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: OFFICE_TITLE,
      fileType: "docx",
      storagePath: pdf.storage_path,
      convertedStoragePath: convertedPath,
    });
    // Error states: a PDF whose bytes are gone, and a "video" that is a
    // picture, so the player cannot decode it.
    const missingFile = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: MISSING_TITLE,
      storagePath: `${workspaceId}/viewer-languages/missing-${Date.now()}.pdf`,
    });
    const brokenVideo = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: BROKEN_VIDEO_TITLE,
      fileType: "webm",
      storagePath: image.storage_path,
    });

    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: ROOM_NAME,
    });
    const folder = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: FOLDER_NAME,
      dataRoomId: room.id,
    });
    const roomFilePath = `${workspaceId}/viewer-languages/${ROOM_FILE_TITLE}`;
    await putTestObject(
      { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: roomFilePath },
      pdfBytes,
    );
    const roomFile = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: ROOM_FILE_TITLE,
      storagePath: roomFilePath,
      dataRoomId: room.id,
      sizeBytes: pdfBytes.length,
    });
    await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: FOLDER_FILE_TITLE,
      storagePath: roomFilePath,
      dataRoomId: room.id,
      folderId: folder.id,
      sizeBytes: pdfBytes.length,
    });

    const passwordHash = await bcrypt.hash(LINK_PASSWORD, 10);
    const links = {} as Record<TranslatedLanguage, LanguageLinks>;
    for (const language of TRANSLATED_LANGUAGES) {
      const createLink = async (
        name: string,
        overrides: Partial<LinkInsert>,
      ): Promise<LinkRow> =>
        await insertLink({
          workspace_id: workspaceId,
          created_by: ownerId,
          name: `${name} ${language}`,
          public_language_override: language,
          can_download: true,
          apply_watermark: false,
          screenshot_protection: false,
          ...overrides,
        });
      links[language] = {
        pdf: await createLink("2001", {
          document_id: pdf.id,
          show_feedback: true,
          show_qas: true,
          curated_qas: [{ question: "2026?", answer: "4417." }],
          comments_enabled: true,
        }),
        office: await createLink("2002", { document_id: office.id }),
        image: await createLink("2003", { document_id: image.id }),
        video: await createLink("2004", { document_id: video.id }),
        audio: await createLink("2005", { document_id: audio.id }),
        missingFile: await createLink("2006", {
          document_id: missingFile.id,
        }),
        brokenVideo: await createLink("2007", {
          document_id: brokenVideo.id,
        }),
        expired: await createLink("2008", {
          document_id: pdf.id,
          expires_at: new Date(Date.now() - 60_000).toISOString(),
        }),
        password: await createLink("2009", {
          document_id: pdf.id,
          password_hash: passwordHash,
        }),
        email: await createLink("2010", {
          document_id: pdf.id,
          email_verification: true,
        }),
        room: await createLink("2011", { data_room_id: room.id }),
      };
    }

    fixtures = {
      pdf,
      office,
      image,
      video,
      audio,
      missingFile,
      brokenVideo,
      roomId: room.id,
      roomFile,
      links,
      ignoredTexts: [workspaceName, room.description ?? ""],
    };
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

  for (const language of TRANSLATED_LANGUAGES) {
    const messages: PublicMessages = getPublicMessages(language);
    const pdfCopy = messages.viewer.pdf;
    const review = async (page: Page, state: string): Promise<void> =>
      await reviewState(page, language, state, fixtures.ignoredTexts);

    test(`${language}: the PDF viewer with its search, panels, menus and the cookie banner`, async ({
      browser,
    }) => {
      test.setTimeout(240_000);
      const { context, page } = await openPage(
        browser,
        documentUrl(fixtures.pdf, fixtures.links[language].pdf),
        { consent: false },
      );
      try {
        await waitForPdf(page);
        await expect(page).toHaveTitle(
          new RegExp(escapeRegExp(messages.metadata.documentViewerTitle)),
        );
        await expect(page.locator('meta[name="description"]')).toHaveAttribute(
          "content",
          messages.metadata.documentViewerDescription,
        );

        const banner = page.getByText(messages.cookieBanner.title, {
          exact: true,
        });
        await expect(banner).toBeVisible({ timeout: 15_000 });
        await review(page, "cookie-banner");
        await page
          .getByRole("button", {
            name: messages.cookieBanner.customize,
            exact: true,
          })
          .click();
        await expect(
          page.getByRole("switch", {
            name: messages.cookieBanner.toggleAnalytics,
            exact: true,
          }),
        ).toBeVisible();
        await review(page, "cookie-banner-customize");
        await page
          .getByRole("button", {
            name: messages.cookieBanner.savePreferences,
            exact: true,
          })
          .click();
        await expect(banner).toBeHidden();

        await review(page, "pdf");

        await page
          .getByRole("button", { name: pdfCopy.search, exact: true })
          .click();
        const searchInput = page.getByLabel(pdfCopy.searchDocument, {
          exact: true,
        });
        await searchInput.fill(PDF_WORDS[0]);
        await expect(page.getByText("1/1", { exact: true })).toBeVisible({
          timeout: 15_000,
        });
        await review(page, "pdf-search");
        await searchInput.fill("9999");
        await expect(
          page.getByText(pdfCopy.noResults, { exact: true }),
        ).toBeVisible({ timeout: 15_000 });
        await review(page, "pdf-search-no-results");
        await page.keyboard.press("Escape");

        await page
          .getByRole("button", { name: pdfCopy.showSidebar, exact: true })
          .click();
        await page
          .getByRole("tab", { name: pdfCopy.pages, exact: true })
          .click();
        await expect(page.locator("[data-dk-thumbnail]").first()).toBeVisible({
          timeout: 15_000,
        });
        await review(page, "pdf-pages");
        await page
          .getByRole("tab", { name: pdfCopy.outline, exact: true })
          .click();
        await expect(
          page.getByText(pdfCopy.noBookmarks, { exact: true }),
        ).toBeVisible();
        await review(page, "pdf-outline");
        await page
          .getByRole("tab", { name: pdfCopy.files, exact: true })
          .click();
        await expect(
          page.getByText(pdfCopy.noAttachments, { exact: true }),
        ).toBeVisible();
        await review(page, "pdf-files");

        // The zoom button is named "<zoom level> <percent>" (DK-48).
        await page
          .getByRole("button", {
            name: new RegExp(`^${escapeRegExp(pdfCopy.zoomLevel)} `),
          })
          .click();
        await expect(
          page.getByRole("menuitem", { name: pdfCopy.pageFit, exact: true }),
        ).toBeVisible();
        await review(page, "pdf-zoom-menu");
        await page.keyboard.press("Escape");

        await page
          .getByRole("button", { name: messages.header.feedback, exact: true })
          .click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await review(page, "pdf-feedback");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();

        await page
          .getByRole("button", { name: messages.header.qAndA, exact: true })
          .click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await review(page, "pdf-questions");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();

        // Comments are always available on a PDF whose link allows them.
        await page
          .getByRole("switch", {
            name: messages.header.showComments,
            exact: true,
          })
          .click();
        await expect(
          page.getByRole("switch", {
            name: messages.header.hideComments,
            exact: true,
          }),
        ).toBeVisible();
        await review(page, "pdf-comments");
      } finally {
        await context.close();
      }
    });

    test(`${language}: the Office file, image, video and audio viewers`, async ({
      browser,
    }) => {
      test.setTimeout(240_000);
      const links = fixtures.links[language];

      const office = await openPage(
        browser,
        documentUrl(fixtures.office, links.office),
      );
      try {
        await waitForPdf(office.page);
        await review(office.page, "office");
      } finally {
        await office.context.close();
      }

      const image = await openPage(
        browser,
        documentUrl(fixtures.image, links.image),
      );
      try {
        const picture = image.page.getByAltText(messages.viewer.image.alt, {
          exact: true,
        });
        await expect(picture).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await expect
          .poll(() =>
            picture.evaluate(
              (element) => (element as HTMLImageElement).naturalWidth,
            ),
          )
          .toBeGreaterThan(0);
        await review(image.page, "image");
      } finally {
        await image.context.close();
      }

      const video = await openPage(
        browser,
        documentUrl(fixtures.video, links.video),
      );
      try {
        const player = video.page.locator(".video-js");
        await expect(player).toBeVisible({ timeout: READY_TIMEOUT_MS });
        // The control bar is attached, with its labels, but video.js shows it
        // only once playback has started.
        await expect(player.locator(".vjs-control-bar")).toBeAttached();
        await review(video.page, "video");
        await player.locator(".vjs-big-play-button").click();
        await expect(player).toHaveClass(/vjs-has-started/);
        await player.hover();
        await expect(player.locator(".vjs-control-bar")).toBeVisible();
        await review(video.page, "video-playing");
        await player.locator(".vjs-volume-panel").hover();
        await expect(player.locator(".vjs-volume-control")).toBeVisible();
        await review(video.page, "video-volume-menu");
      } finally {
        await video.context.close();
      }

      const audio = await openPage(
        browser,
        documentUrl(fixtures.audio, links.audio),
      );
      try {
        await expect(audio.page.locator("audio")).toBeVisible({
          timeout: READY_TIMEOUT_MS,
        });
        await review(audio.page, "audio");
      } finally {
        await audio.context.close();
      }
    });

    test(`${language}: gates and error states`, async ({ browser }) => {
      test.setTimeout(240_000);
      const links = fixtures.links[language];

      const expired = await openPage(
        browser,
        documentUrl(fixtures.pdf, links.expired),
      );
      try {
        await expect(
          expired.page.getByText(messages.common.linkUnavailable, {
            exact: true,
          }),
        ).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await review(expired.page, "error-expired-link");
      } finally {
        await expired.context.close();
      }

      const missing = await openPage(
        browser,
        documentUrl(fixtures.missingFile, links.missingFile),
      );
      try {
        await expect(
          missing.page
            .getByText(
              anyOf([
                ...Object.values(pdfCopy.loadError).map((copy) => copy.title),
                pdfCopy.couldNotLoad,
                messages.common.linkUnavailable,
                messages.viewer.securePreviewUnavailable,
                messages.viewer.noAccess("doc"),
                messages.viewer.previewNotReady,
                messages.messages.previewFailed,
                messages.messages.previewFailedCanDownload,
              ]),
            )
            .first(),
        ).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await review(missing.page, "error-missing-file");
      } finally {
        await missing.context.close();
      }

      const brokenVideo = await openPage(
        browser,
        documentUrl(fixtures.brokenVideo, links.brokenVideo),
      );
      try {
        await expect(
          brokenVideo.page
            .getByText(
              anyOf([
                messages.player.videoCodecUnsupportedDownload,
                messages.player.videoCodecUnsupported,
                messages.player.videoPlayerFailed,
                messages.player.unableToPlayVideo,
                messages.messages.previewFailed,
                messages.messages.previewFailedCanDownload,
              ]),
            )
            .first(),
        ).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await review(brokenVideo.page, "error-video");
      } finally {
        await brokenVideo.context.close();
      }

      const password = await openPage(
        browser,
        documentUrl(fixtures.pdf, links.password),
      );
      try {
        const input = password.page.getByLabel(
          messages.common.accessPasswordLabel,
          { exact: true },
        );
        await expect(input).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await review(password.page, "gate-password");
        await input.fill("0000");
        await password.page
          .getByRole("button", { name: messages.document.unlock, exact: true })
          .click();
        await expect(
          password.page.getByText(messages.common.incorrectPassword, {
            exact: true,
          }),
        ).toBeVisible({ timeout: 15_000 });
        await review(password.page, "gate-password-wrong");
      } finally {
        await password.context.close();
      }

      const email = await openPage(
        browser,
        documentUrl(fixtures.pdf, links.email),
      );
      try {
        const input = email.page.getByLabel(messages.common.emailAddressLabel, {
          exact: true,
        });
        await expect(input).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await review(email.page, "gate-email");
        await input.fill(uniqueEmail(`languages-${language}`));
        await email.page
          .getByRole("button", { name: messages.common.sendCode, exact: true })
          .click();
        await expect(
          email.page.getByLabel(messages.common.verificationCodeLabel, {
            exact: true,
          }),
        ).toBeVisible({ timeout: 30_000 });
        await review(email.page, "gate-email-code");
      } finally {
        await email.context.close();
      }
    });

    test(`${language}: a room, a folder in it and a file inside it`, async ({
      browser,
    }) => {
      test.setTimeout(240_000);
      const link = fixtures.links[language].room;
      const { context, page } = await openPage(
        browser,
        roomUrl(fixtures.roomId, link),
      );
      try {
        await expect(
          page.getByText(messages.dataRoom.browseFolders, { exact: true }),
        ).toBeVisible({ timeout: READY_TIMEOUT_MS });
        await expect(page).toHaveTitle(
          new RegExp(escapeRegExp(messages.metadata.dataRoomViewerTitle)),
        );
        await review(page, "room");

        await page
          .getByRole("button", { name: messages.header.download, exact: true })
          .click();
        await expect(
          page.getByRole("menuitem", {
            name: messages.dataRoom.downloadEntireDataRoomZip,
            exact: true,
          }),
        ).toBeVisible();
        await review(page, "room-download-menu");
        await page.keyboard.press("Escape");

        await page
          .getByRole("link", {
            name: `${messages.dataRoom.open} ${FOLDER_NAME}`,
            exact: true,
          })
          .filter({ visible: true })
          .first()
          .click();
        await expect(
          page.getByRole("navigation", {
            name: messages.dataRoom.breadcrumbs,
            exact: true,
          }),
        ).toContainText(FOLDER_NAME);
        await expect(
          page.getByText(FOLDER_FILE_TITLE).filter({ visible: true }).first(),
        ).toBeVisible();
        await review(page, "room-folder");

        await page.goto(
          `${roomUrl(fixtures.roomId, link)}/${fixtures.roomFile.id}`,
          { waitUntil: "domcontentloaded" },
        );
        await waitForPdf(page);
        await expect(page).toHaveTitle(
          new RegExp(escapeRegExp(messages.metadata.documentViewerTitle)),
        );
        await expect(
          page.getByRole("button", {
            name: messages.header.backToDataRoom,
            exact: true,
          }),
        ).toBeVisible();
        await review(page, "room-file");
      } finally {
        await context.close();
      }
    });

    test(`${language}: a 360 px phone`, async ({ browser }) => {
      test.setTimeout(240_000);
      const links = fixtures.links[language];
      const { context, page } = await openPage(
        browser,
        documentUrl(fixtures.pdf, links.pdf),
        { consent: false, viewport: PHONE },
      );
      try {
        await waitForPdf(page);
        const banner = page.getByText(messages.cookieBanner.title, {
          exact: true,
        });
        await expect(banner).toBeVisible({ timeout: 15_000 });
        await review(page, "phone-cookie-banner");
        await page
          .getByRole("button", {
            name: messages.cookieBanner.reject,
            exact: true,
          })
          .click();
        await expect(banner).toBeHidden();

        // Below 640 px the toolbar shows icons with labels, so German fits.
        const { scrollWidth, clientWidth } = await page
          .locator("[data-dk-pdf-toolbar]")
          .evaluate((element) => ({
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
          }));
        expect(
          scrollWidth,
          `the ${language} toolbar overflows a 360 px phone`,
        ).toBeLessThanOrEqual(clientWidth);
        await review(page, "phone-pdf");

        await page
          .getByRole("button", { name: pdfCopy.moreActions, exact: true })
          .click();
        await expect(
          page.getByRole("menuitem", { name: pdfCopy.rotateLeft, exact: true }),
        ).toBeVisible();
        await review(page, "phone-more-actions");
        await page.keyboard.press("Escape");

        await page
          .getByRole("button", { name: pdfCopy.openSidebar, exact: true })
          .click();
        await expect(
          page.getByRole("dialog", {
            name: pdfCopy.documentNavigation,
            exact: true,
          }),
        ).toBeVisible();
        await review(page, "phone-sidebar");
        await page.keyboard.press("Escape");

        await page.goto(roomUrl(fixtures.roomId, links.room), {
          waitUntil: "domcontentloaded",
        });
        await page
          .getByRole("button", {
            name: messages.dataRoom.browseFolders,
            exact: true,
          })
          .click();
        await expect(
          page.getByRole("dialog", {
            name: messages.dataRoom.foldersTitle,
            exact: true,
          }),
        ).toBeVisible();
        await review(page, "phone-room-folders");
      } finally {
        await context.close();
      }
    });
  }
});
