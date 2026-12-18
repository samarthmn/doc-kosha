import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import type { Database } from "../../src/types/generated/supabase";
import { DATA_ROOM_STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import type { PublicLanguage } from "../../src/modules/public-links/types";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import {
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  insertWatermark,
  waitForDocumentByTitle,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { getNewestMailpitMessageId, waitForOtpCode } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// DK-13 (decision 20, Q15, Q16): on a watermark link, images and video show
// the mark on screen at every zoom, playing, paused and in the player's
// fullscreen, on phones too. If the mark cannot be drawn, the file is not
// shown and V3 appears. Downloads stay allowed and unmarked (O4).

const LANGUAGES = [
  "en",
  "fr",
  "es",
  "de",
] as const satisfies readonly PublicLanguage[];
const MARK_TEXT = "DK13 ON-SCREEN MARK";
const VIEWER_IP = "203.0.113.7";
const IMAGE_TITLE = "dk13-mark.png";
const VIDEO_TITLE = "dk13-mark.webm";
const READY_TIMEOUT_MS = 60_000;
const WINDOW = { width: 1280, height: 800 };
const PHONE = { width: 360, height: 740 };
const ZOOM_LEVELS = [0.5, 1, 4] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const WATERMARK_ROUTE = "**/api/public/links/watermark";
const FILE_ROUTE = "/api/public/links/file";
const OVERLAY = "[data-dk-on-screen-watermark]";
const STAMP = "[data-dk-watermark-stamp]";
const O4 =
  "PDF and Office files get the mark burned in. Images and video show it on screen, and their downloads are not marked. Audio has no mark.";

type LinkInsert = Database["public"]["Tables"]["links"]["Insert"];

type Fixtures = {
  ownerPage: Page;
  imageBytes: Buffer;
  videoBytes: Buffer;
  image: DocumentRow;
  video: DocumentRow;
  roomId: string;
  roomImage: DocumentRow;
  roomVideo: DocumentRow;
  imageLink: LinkRow;
  videoLink: LinkRow;
  roomLink: LinkRow;
  /** Watermark links without email verification, one pair per language. */
  failureLinks: Record<PublicLanguage, { image: LinkRow; video: LinkRow }>;
};

const createPng = async (page: Page): Promise<Buffer> => {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 500;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas");
    const gradient = context.createLinearGradient(0, 0, 800, 500);
    gradient.addColorStop(0, "#f8fafc");
    gradient.addColorStop(1, "#0f172a");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 800, 500);
    return canvas.toDataURL("image/png");
  });
  return Buffer.from(dataUrl.split(",")[1] ?? "", "base64");
};

// Chromium records a canvas as WebM, and Playwright's Chromium plays it back.
// Eight seconds leaves time to check the mark while the clip plays.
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
    await new Promise((resolve) => window.setTimeout(resolve, 8_000));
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

const roomFileUrl = (
  roomId: string,
  link: LinkRow,
  document: DocumentRow,
): string => `/r/${roomId}/${link.id}/${document.id}`;

const verifyPublicRoomEmail = async (args: {
  request: APIRequestContext;
  linkId: string;
  dataRoomId: string;
  email: string;
}): Promise<void> => {
  const baselineMessageId = await getNewestMailpitMessageId({
    to: args.email,
    subjectIncludes: "Verification Code",
  });
  const sinceMs = Date.now();
  const target = { linkId: args.linkId, dataRoomId: args.dataRoomId };
  const send = await args.request.post("/api/public/links/otp", {
    data: { action: "send", ...target, email: args.email },
  });
  expect(send.status()).toBe(200);
  const code = await waitForOtpCode({
    to: args.email,
    sinceMs,
    subjectIncludes: "Verification Code",
    baselineMessageId,
  });
  const verify = await args.request.post("/api/public/links/otp", {
    data: { action: "verify", ...target, email: args.email, code },
  });
  expect(verify.status()).toBe(200);
};

/** A viewer context; the forwarded IP makes the mark's IP line known. */
const newViewerContext = async (
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<BrowserContext> => {
  const context = await browser.newContext({
    viewport: WINDOW,
    ...options,
    extraHTTPHeaders: { "x-forwarded-for": VIEWER_IP },
  });
  await seedDeniedAnalyticsConsentCookie(context);
  return context;
};

/** The template text, then the verified email, the IP and the date. */
const expectViewerLines = (lines: readonly string[], email: string): void => {
  expect(lines).toHaveLength(4);
  expect(lines[0]).toBe(MARK_TEXT);
  expect(lines[1].toLowerCase()).toBe(email.toLowerCase());
  expect(lines[2]).toBe(VIEWER_IP);
  expect(lines[3]).toMatch(ISO_DATE);
  expect(Math.abs(Date.parse(lines[3]) - Date.now())).toBeLessThan(15 * 60_000);
};

/** The first watermark answer the page gets: the route marks images and video. */
const expectWatermarkAnswer = (page: Page, email: string): Promise<void> =>
  page
    .waitForResponse(
      (response) =>
        response.url().includes("/api/public/links/watermark") &&
        response.request().method() === "POST",
      { timeout: READY_TIMEOUT_MS },
    )
    .then(async (response) => {
      expect(response.status()).toBe(200);
      const body = (await response.json()) as {
        apply?: unknown;
        lines?: string[];
      };
      expect(body.apply).toBe(true);
      expectViewerLines(body.lines ?? [], email);
    });

/**
 * The mark is on screen over the whole file, and every stamp says the
 * template text, the viewer's email, IP and the date.
 */
const expectMarkOver = async (
  page: Page,
  media: Locator,
  email: string,
): Promise<void> => {
  const overlay = page.locator(OVERLAY);
  await expect(overlay).toHaveCount(1);
  await expect(overlay).toBeVisible();
  const stampTexts = await overlay
    .locator(STAMP)
    .evaluateAll((stamps) => stamps.map((stamp) => stamp.textContent ?? ""));
  expect(stampTexts.length).toBeGreaterThan(0);
  expect(new Set(stampTexts).size).toBe(1);
  expectViewerLines(stampTexts[0].split("\n"), email);

  const placement = await media.evaluate(
    (element, selectors) => {
      const mediaBox = element.getBoundingClientRect();
      const overlayElement = document.querySelector(selectors.overlay);
      if (!overlayElement) return null;
      const overlayBox = overlayElement.getBoundingClientRect();
      const stampsOnMedia = [
        ...overlayElement.querySelectorAll(selectors.stamp),
      ].filter((stamp) => {
        const box = stamp.getBoundingClientRect();
        return (
          box.right > mediaBox.left &&
          box.left < mediaBox.right &&
          box.bottom > mediaBox.top &&
          box.top < mediaBox.bottom
        );
      }).length;
      return {
        mediaArea: mediaBox.width * mediaBox.height,
        covers:
          overlayBox.left <= mediaBox.left + 1 &&
          overlayBox.top <= mediaBox.top + 1 &&
          overlayBox.right >= mediaBox.right - 1 &&
          overlayBox.bottom >= mediaBox.bottom - 1,
        stampsOnMedia,
      };
    },
    { overlay: OVERLAY, stamp: STAMP },
  );
  expect(placement).not.toBeNull();
  expect(placement?.mediaArea ?? 0).toBeGreaterThan(0);
  expect(placement?.covers).toBe(true);
  expect(placement?.stampsOnMedia ?? 0).toBeGreaterThan(0);
};

const expectImageLoaded = async (picture: Locator): Promise<void> => {
  await expect(picture).toBeVisible({ timeout: READY_TIMEOUT_MS });
  await expect
    .poll(() =>
      picture.evaluate((element) => (element as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
};

/** The player got its source (only after the mark is drawn) and metadata. */
const expectVideoSourced = async (media: Locator): Promise<void> => {
  await expect
    .poll(
      () =>
        media.evaluate((element) => {
          const video = element as HTMLVideoElement;
          return video.readyState >= 1 ? video.currentSrc : "";
        }),
      { timeout: READY_TIMEOUT_MS },
    )
    .toContain(FILE_ROUTE);
};

/** Requests for the file itself, which a failed mark must never make. */
const recordFileRequests = (page: Page): string[] => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(FILE_ROUTE)) requests.push(request.url());
  });
  return requests;
};

type Probe = {
  pictureInPicture: string;
  fullscreenChanges: Array<string | null>;
};

test.describe("On-screen watermarks for images and video @core", () => {
  let setupContext: BrowserContext | undefined;
  let scratchDirectory: string | undefined;
  let fixtures: Fixtures;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(360_000);
    const scratchRoot = path.join(process.cwd(), "tmp");
    await mkdir(scratchRoot, { recursive: true });
    scratchDirectory = await mkdtemp(path.join(scratchRoot, "e2e-watermark-"));

    setupContext = await browser.newContext();
    const ownerPage = await setupContext.newPage();
    const { workspaceId } = await provisionCoreWorkspace(ownerPage);

    const imageBytes = await createPng(ownerPage);
    const videoBytes = await createWebm(ownerPage);
    const filePaths: string[] = [];
    for (const [name, bytes] of [
      [IMAGE_TITLE, imageBytes],
      [VIDEO_TITLE, videoBytes],
    ] as const) {
      const filePath = path.join(scratchDirectory, name);
      await writeFile(filePath, bytes);
      filePaths.push(filePath);
    }
    await uploadDocumentsViaModal(ownerPage, filePaths);
    const [image, video] = await Promise.all(
      [IMAGE_TITLE, VIDEO_TITLE].map((title) =>
        waitForDocumentByTitle({ workspaceId, title, dataRoomId: null }),
      ),
    );
    const ownerId = image.created_by;
    const watermarkId = await insertWatermark(workspaceId, {
      text: MARK_TEXT,
    });

    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Watermark room"),
    });
    const putRoomFile = async (
      title: string,
      fileType: string,
      bytes: Buffer,
    ): Promise<DocumentRow> => {
      const storagePath = `${workspaceId}/watermark-media/${Date.now()}-${title}`;
      await putTestObject(
        { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: storagePath },
        bytes,
      );
      return await insertDocumentFixture({
        workspaceId,
        createdBy: ownerId,
        title,
        fileType,
        storagePath,
        dataRoomId: room.id,
        sizeBytes: bytes.length,
      });
    };
    const roomImage = await putRoomFile(IMAGE_TITLE, "png", imageBytes);
    const roomVideo = await putRoomFile(VIDEO_TITLE, "webm", videoBytes);

    const markedLink = async (
      name: string,
      overrides: Partial<LinkInsert>,
    ): Promise<LinkRow> =>
      await insertLink({
        workspace_id: workspaceId,
        created_by: ownerId,
        name: uniqueName(name),
        apply_watermark: true,
        watermark_id: watermarkId,
        dynamic_watermark_email: true,
        dynamic_watermark_ip: true,
        dynamic_watermark_datetime: true,
        dynamic_watermark_variables: true,
        email_verification: true,
        can_download: true,
        screenshot_protection: false,
        ...overrides,
      });

    const failureLinks = {} as Fixtures["failureLinks"];
    for (const language of LANGUAGES) {
      failureLinks[language] = {
        image: await markedLink(`Failing image ${language}`, {
          document_id: image.id,
          // No email in the mark: an email mark turns on the email gate, and
          // these tests must reach the failure message, not the gate.
          dynamic_watermark_email: false,
          email_verification: false,
          public_language_override: language,
        }),
        video: await markedLink(`Failing video ${language}`, {
          document_id: video.id,
          // No email in the mark: an email mark turns on the email gate, and
          // these tests must reach the failure message, not the gate.
          dynamic_watermark_email: false,
          email_verification: false,
          public_language_override: language,
        }),
      };
    }

    fixtures = {
      ownerPage,
      imageBytes,
      videoBytes,
      image,
      video,
      roomId: room.id,
      roomImage,
      roomVideo,
      imageLink: await markedLink("Marked image", { document_id: image.id }),
      videoLink: await markedLink("Marked video", { document_id: video.id }),
      roomLink: await markedLink("Marked room", { data_room_id: room.id }),
      failureLinks,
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

  test("the image shows the mark at 50 %, 100 % and 400 % zoom and on a phone", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const { image, imageLink } = fixtures;
    const messages = getPublicMessages("en");
    const email = uniqueEmail("watermark-image");

    // Verify the viewer's email once; every layout reuses the cookies.
    const verified = await newViewerContext(browser);
    let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;
    try {
      await verifyPublicDocumentEmail({
        request: verified.request,
        linkId: imageLink.id,
        documentId: image.id,
        email,
      });
      storageState = await verified.storageState();
    } finally {
      await verified.close();
    }

    // Browser zoom z lays the page out in a window 1/z as wide and tall in
    // CSS pixels, drawn at z device pixels per CSS pixel.
    const layouts: Array<{ label: string; options: BrowserContextOptions }> = [
      ...ZOOM_LEVELS.map((zoom) => ({
        label: `${zoom * 100} % zoom`,
        options: {
          viewport: {
            width: Math.round(WINDOW.width / zoom),
            height: Math.round(WINDOW.height / zoom),
          },
          deviceScaleFactor: zoom,
        },
      })),
      {
        label: "phone",
        options: {
          viewport: PHONE,
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
        },
      },
    ];

    for (const { label, options } of layouts) {
      await test.step(label, async () => {
        const context = await newViewerContext(browser, {
          ...options,
          storageState,
        });
        try {
          const page = await context.newPage();
          const answer = expectWatermarkAnswer(page, email);
          await page.goto(documentUrl(image, imageLink), {
            waitUntil: "domcontentloaded",
          });
          await answer;

          const picture = page.getByAltText(messages.viewer.image.alt, {
            exact: true,
          });
          await expectImageLoaded(picture);
          await expectMarkOver(page, picture, email);
          // The mark sits in the image's zoom wrapper, with the image.
          await expect(
            page.locator(`[data-dk-image-zoom] ${OVERLAY}`),
          ).toHaveCount(1);
          await expect(page.locator("[data-dk-image-zoom] img")).toHaveCount(1);
        } finally {
          await context.close();
        }
      });
    }
  });

  test("the video shows the mark before play, playing, paused and in the player's fullscreen", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { video, videoLink } = fixtures;
    const email = uniqueEmail("watermark-video");
    const context = await newViewerContext(browser);
    try {
      await verifyPublicDocumentEmail({
        request: context.request,
        linkId: videoLink.id,
        documentId: video.id,
        email,
      });
      const page = await context.newPage();
      const answer = expectWatermarkAnswer(page, email);
      await page.goto(documentUrl(video, videoLink), {
        waitUntil: "domcontentloaded",
      });
      await answer;

      const player = page.locator(".video-js");
      const media = player.locator("video");
      await expect(player).toBeVisible({ timeout: READY_TIMEOUT_MS });
      // The mark is inside the player element, so its fullscreen keeps it.
      await expect(player.locator(OVERLAY)).toHaveCount(1);
      await expectVideoSourced(media);
      await expectMarkOver(page, media, email);

      await player.locator(".vjs-big-play-button").click();
      await expect(player).toHaveClass(/vjs-playing/);
      await expect
        .poll(() =>
          media.evaluate(
            (element) => (element as HTMLVideoElement).currentTime,
          ),
        )
        .toBeGreaterThan(0);
      await expectMarkOver(page, media, email);

      await player.hover();
      await player.locator(".vjs-play-control").click();
      await expect(player).toHaveClass(/vjs-paused/);
      await expectMarkOver(page, media, email);

      await player.hover();
      await player.locator(".vjs-fullscreen-control").click();
      await expect
        .poll(() =>
          page.evaluate(
            (overlay) =>
              Boolean(
                document.fullscreenElement?.classList.contains("video-js") &&
                document.fullscreenElement.querySelector(overlay),
              ),
            OVERLAY,
          ),
        )
        .toBe(true);
      await expectMarkOver(page, media, email);
      await page.evaluate(() => document.exitFullscreen());
      await expect
        .poll(() => page.evaluate(() => document.fullscreenElement === null))
        .toBe(true);
    } finally {
      await context.close();
    }
  });

  test("picture-in-picture is unavailable and the bare video never stays fullscreen", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { video, videoLink } = fixtures;
    const email = uniqueEmail("watermark-pip");
    const context = await newViewerContext(browser);
    try {
      await verifyPublicDocumentEmail({
        request: context.request,
        linkId: videoLink.id,
        documentId: video.id,
        email,
      });
      const page = await context.newPage();
      await page.goto(documentUrl(video, videoLink), {
        waitUntil: "domcontentloaded",
      });
      const player = page.locator(".video-js");
      const media = player.locator("video");
      await expect(player.locator(OVERLAY)).toBeVisible({
        timeout: READY_TIMEOUT_MS,
      });
      await expectVideoSourced(media);

      await expect(
        player.locator(".vjs-picture-in-picture-control"),
      ).toHaveCount(0);
      expect(
        await media.evaluate(
          (element) => (element as HTMLVideoElement).disablePictureInPicture,
        ),
      ).toBe(true);

      // Buttons the test adds, so each request comes from a real click.
      await page.evaluate(() => {
        const state: Probe = {
          pictureInPicture: "not asked",
          fullscreenChanges: [],
        };
        (window as unknown as { dkProbe: Probe }).dkProbe = state;
        document.addEventListener("fullscreenchange", () => {
          state.fullscreenChanges.push(
            document.fullscreenElement?.tagName ?? null,
          );
        });
        const addButton = (id: string, onClick: () => void) => {
          const button = document.createElement("button");
          button.id = id;
          button.textContent = id;
          button.style.cssText =
            "position:fixed;top:0;left:0;z-index:2147483647;padding:8px";
          button.addEventListener("click", () => {
            button.remove();
            onClick();
          });
          document.body.append(button);
        };
        const video = () => document.querySelector("video");
        addButton("dk-probe-fullscreen", () => {
          void video()?.requestFullscreen();
        });
        addButton("dk-probe-pip", () => {
          const target = video();
          if (!target) {
            state.pictureInPicture = "no video";
            return;
          }
          target.requestPictureInPicture().then(
            () => {
              state.pictureInPicture = "entered";
            },
            (error: Error) => {
              state.pictureInPicture = error.name;
            },
          );
        });
      });
      const probe = () =>
        page.evaluate(() => (window as unknown as { dkProbe: Probe }).dkProbe);

      await page.locator("#dk-probe-pip").click();
      await expect
        .poll(async () => (await probe()).pictureInPicture)
        .not.toBe("not asked");
      expect((await probe()).pictureInPicture).not.toBe("entered");
      expect(
        await page.evaluate(() => document.pictureInPictureElement === null),
      ).toBe(true);

      // The bare <video> in fullscreen would leave the mark behind: the viewer
      // leaves fullscreen at once and pauses.
      await player.locator(".vjs-big-play-button").click();
      await expect(player).toHaveClass(/vjs-playing/);
      await page.locator("#dk-probe-fullscreen").click();
      await expect
        .poll(async () => {
          const changes = (await probe()).fullscreenChanges;
          return {
            sawVideo: changes.includes("VIDEO"),
            // `at(-1)` is null after leaving fullscreen; `??` would hide it.
            last: changes.length > 0 ? changes.at(-1) : "none",
          };
        })
        .toEqual({ sawVideo: true, last: null });
      expect(
        await page.evaluate(() => document.fullscreenElement === null),
      ).toBe(true);
      expect(
        await media.evaluate((element) => (element as HTMLVideoElement).paused),
      ).toBe(true);
    } finally {
      await context.close();
    }
  });

  test("on a phone without element fullscreen the fullscreen button is absent", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { video, videoLink } = fixtures;
    const email = uniqueEmail("watermark-iphone");
    const context = await newViewerContext(browser, {
      viewport: PHONE,
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    // Like an iPhone: no element Fullscreen API, so only the device's own
    // player could go fullscreen, and it would leave the mark behind.
    await context.addInitScript(() => {
      const documentProto = Document.prototype as unknown as Record<
        string,
        unknown
      >;
      for (const name of [
        "fullscreenEnabled",
        "webkitFullscreenEnabled",
        "fullscreenElement",
        "webkitFullscreenElement",
        "webkitCurrentFullScreenElement",
        "webkitIsFullScreen",
        "exitFullscreen",
        "webkitExitFullscreen",
        "webkitCancelFullScreen",
      ]) {
        delete documentProto[name];
      }
      const elementProto = Element.prototype as unknown as Record<
        string,
        unknown
      >;
      for (const name of [
        "requestFullscreen",
        "webkitRequestFullscreen",
        "webkitRequestFullScreen",
      ]) {
        delete elementProto[name];
      }
    });
    try {
      await verifyPublicDocumentEmail({
        request: context.request,
        linkId: videoLink.id,
        documentId: video.id,
        email,
      });
      const page = await context.newPage();
      const answer = expectWatermarkAnswer(page, email);
      await page.goto(documentUrl(video, videoLink), {
        waitUntil: "domcontentloaded",
      });
      await answer;
      expect(await page.evaluate(() => "exitFullscreen" in document)).toBe(
        false,
      );
      const player = page.locator(".video-js");
      const media = player.locator("video");
      await expect(player.locator(OVERLAY)).toBeVisible({
        timeout: READY_TIMEOUT_MS,
      });
      await expectVideoSourced(media);
      await expectMarkOver(page, media, email);
      await expect(player.locator(".vjs-control-bar")).toBeAttached();
      await expect(player.locator(".vjs-play-control")).toBeAttached();
      await expect(player.locator(".vjs-fullscreen-control")).toHaveCount(0);

      // Double-click fullscreen is off too (away from the centred play button).
      await media.dblclick({ position: { x: 12, y: 12 } });
      await page.waitForTimeout(500);
      await expect(player).not.toHaveClass(/vjs-fullscreen/);
      await expect(page.locator("html")).not.toHaveClass(/vjs-full-window/);
    } finally {
      await context.close();
    }
  });

  test("files in a room show the mark too", async ({ browser }) => {
    test.setTimeout(240_000);
    const { roomId, roomLink, roomImage, roomVideo } = fixtures;
    const messages = getPublicMessages("en");
    const email = uniqueEmail("watermark-room");
    const context = await newViewerContext(browser);
    try {
      await verifyPublicRoomEmail({
        request: context.request,
        linkId: roomLink.id,
        dataRoomId: roomId,
        email,
      });

      const imagePage = await context.newPage();
      const imageAnswer = expectWatermarkAnswer(imagePage, email);
      await imagePage.goto(roomFileUrl(roomId, roomLink, roomImage), {
        waitUntil: "domcontentloaded",
      });
      await imageAnswer;
      const picture = imagePage.getByAltText(messages.viewer.image.alt, {
        exact: true,
      });
      await expectImageLoaded(picture);
      await expectMarkOver(imagePage, picture, email);
      await imagePage.close();

      const videoPage = await context.newPage();
      const videoAnswer = expectWatermarkAnswer(videoPage, email);
      await videoPage.goto(roomFileUrl(roomId, roomLink, roomVideo), {
        waitUntil: "domcontentloaded",
      });
      await videoAnswer;
      const player = videoPage.locator(".video-js");
      const media = player.locator("video");
      await expect(player.locator(OVERLAY)).toBeVisible({
        timeout: READY_TIMEOUT_MS,
      });
      await expectVideoSourced(media);
      await expectMarkOver(videoPage, media, email);
    } finally {
      await context.close();
    }
  });

  for (const language of LANGUAGES) {
    test(`${language}: with the watermark route failing, neither file shows and V3 appears`, async ({
      browser,
    }) => {
      test.setTimeout(180_000);
      const messages = getPublicMessages(language);
      const links = fixtures.failureLinks[language];
      const context = await newViewerContext(browser);
      await context.route(WATERMARK_ROUTE, (route) =>
        route.fulfill({
          status: 500,
          json: { error: "Unable to build watermark overlay" },
        }),
      );
      try {
        for (const [document, link] of [
          [fixtures.image, links.image],
          [fixtures.video, links.video],
        ] as const) {
          const page = await context.newPage();
          const fileRequests = recordFileRequests(page);
          await page.goto(documentUrl(document, link), {
            waitUntil: "domcontentloaded",
          });
          const notice = page
            .getByRole("alert")
            .filter({ hasText: messages.messages.watermarkFailed });
          await expect(notice).toBeVisible({ timeout: READY_TIMEOUT_MS });
          await expect(page.locator("html")).toHaveAttribute("lang", language);
          await page.waitForTimeout(1_000);
          await expect(
            page.getByAltText(messages.viewer.image.alt, { exact: true }),
          ).toHaveCount(0);
          await expect(page.locator("video")).toHaveCount(0);
          await expect(page.locator(OVERLAY)).toHaveCount(0);
          expect(fileRequests).toEqual([]);
          await page.close();
        }
      } finally {
        await context.close();
      }
    });
  }

  test("an empty answer, or none within 5 seconds, also keeps the file hidden behind V3", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const messages = getPublicMessages("en");
    const links = fixtures.failureLinks.en;
    const cases: Array<{
      label: string;
      document: DocumentRow;
      link: LinkRow;
      answer: (route: Route) => Promise<void>;
    }> = [
      {
        label: "apply: false",
        document: fixtures.image,
        link: links.image,
        answer: async (route) => {
          await route.fulfill({ json: { apply: false } });
        },
      },
      {
        label: "an answer after 6.5 seconds",
        document: fixtures.video,
        link: links.video,
        answer: async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 6_500));
          await route
            .fulfill({ json: { apply: true, lines: ["late"] } })
            .catch(() => undefined);
        },
      },
    ];
    for (const { label, document, link, answer } of cases) {
      await test.step(label, async () => {
        const context = await newViewerContext(browser);
        await context.route(WATERMARK_ROUTE, answer);
        try {
          const page = await context.newPage();
          const fileRequests = recordFileRequests(page);
          await page.goto(documentUrl(document, link), {
            waitUntil: "domcontentloaded",
          });
          const notice = page
            .getByRole("alert")
            .filter({ hasText: messages.messages.watermarkFailed });
          await expect(notice).toBeVisible({ timeout: READY_TIMEOUT_MS });
          // A late answer changes nothing.
          await page.waitForTimeout(3_000);
          await expect(notice).toBeVisible();
          await expect(page.locator(OVERLAY)).toHaveCount(0);
          await expect(page.locator("video")).toHaveCount(0);
          expect(fileRequests).toEqual([]);
        } finally {
          await context.close();
        }
      });
    }
  });

  test("downloads still work on watermark links, and are not marked", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const messages = getPublicMessages("en");
    for (const [document, link, bytes] of [
      [fixtures.image, fixtures.imageLink, fixtures.imageBytes],
      [fixtures.video, fixtures.videoLink, fixtures.videoBytes],
    ] as const) {
      const context = await newViewerContext(browser);
      try {
        await verifyPublicDocumentEmail({
          request: context.request,
          linkId: link.id,
          documentId: document.id,
          email: uniqueEmail("watermark-download"),
        });
        const page = await context.newPage();
        await page.goto(documentUrl(document, link), {
          waitUntil: "domcontentloaded",
        });
        await expect(page.locator(OVERLAY)).toBeVisible({
          timeout: READY_TIMEOUT_MS,
        });
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          page
            .getByRole("button", {
              name: messages.header.download,
              exact: true,
            })
            .click(),
        ]);
        const downloaded = await readFile(await download.path());
        expect(downloaded.equals(bytes)).toBe(true);
      } finally {
        await context.close();
      }
    }
  });

  test("link settings say which files get which mark, for document and room links", async () => {
    test.setTimeout(180_000);
    const { ownerPage } = fixtures;
    for (const { url, link } of [
      {
        url: `/documents/view/${fixtures.image.id}/share`,
        link: fixtures.imageLink,
      },
      { url: `/data-rooms/${fixtures.roomId}/share`, link: fixtures.roomLink },
    ]) {
      await ownerPage.goto(url, { waitUntil: "domcontentloaded" });
      const row = ownerPage
        .getByRole("listitem")
        .filter({ hasText: link.name ?? "" });
      await row
        .getByRole("button", { name: "Edit" })
        .click({ timeout: 30_000 });
      await ownerPage.getByRole("tab", { name: "Security" }).click();
      await expect(ownerPage.getByText(O4, { exact: true })).toBeVisible();
      await expect(
        ownerPage.getByRole("switch", { name: "Toggle watermark" }),
      ).toHaveAccessibleDescription(O4);
    }
  });
});
