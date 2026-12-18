import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertLink,
  waitForDocumentByTitle,
  waitForDocumentConversionStatus,
  type DocumentRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import {
  readInstalledEngine,
  sprint2EngineSkipReason,
} from "./helpers/engineBuild";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { getNewestMailpitMessageId, waitForOtpCode } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";

// Needs the Sprint 2 engine (release 0.0.29 or later, or `pnpm engine:local`),
// so it is tagged @engine and runs only through `pnpm e2e:engine`. On a
// release that cannot open these files (0.0.28 and older) it skips and says why.
const SKIP_REASON = sprint2EngineSkipReason(readInstalledEngine());
const FOLDER = path.join(process.cwd(), "tests/fixtures/sprint-2-engine");
const FILES = [
  { kind: "chart", file: "chart-pptx-office-col.pptx" },
  { kind: "shapes", file: "shp-style-inserted-arrow.pptx" },
  { kind: "SmartArt", file: "sa-pptx-list-office-hostrel.pptx" },
  { kind: "GIF picture", file: "img-pptx-pic-gif.pptx" },
  { kind: "TIFF picture", file: "img-pptx-pic-tif-lzw.pptx" },
] as const;

const expectFirstPageDrawn = async (page: Page): Promise<void> => {
  await expect(page.locator('[data-dk-pdf-state="ready"]')).toBeVisible({
    timeout: 60_000,
  });
  const canvas = page.locator(
    '[data-page-number="1"] .canvasWrapper canvas:not([aria-hidden="true"])',
  );
  await expect(canvas.first()).toBeVisible({ timeout: 30_000 });
  // Non-blank: at least one pixel differs from the first pixel's colour.
  await expect
    .poll(
      () =>
        canvas.first().evaluate((element) => {
          const target = element as HTMLCanvasElement;
          const context = target.getContext("2d");
          if (!context || target.width === 0 || target.height === 0) {
            return false;
          }
          const { data } = context.getImageData(
            0,
            0,
            target.width,
            target.height,
          );
          for (let index = 4; index < data.length; index += 4) {
            if (
              data[index] !== data[0] ||
              data[index + 1] !== data[1] ||
              data[index + 2] !== data[2] ||
              data[index + 3] !== data[3]
            ) {
              return true;
            }
          }
          return false;
        }),
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect(page.locator("[data-dk-preview-fallback]")).toHaveCount(0);
  await expect(page.locator("[data-dk-preview-failed]")).toHaveCount(0);
  await expect(page.getByText(/couldn.t (show|preview|convert)/i)).toHaveCount(
    0,
  );
};

test.describe("Sprint 2 engine test files @engine", () => {
  test.skip(SKIP_REASON !== null, SKIP_REASON ?? "");

  test("each Office file converts and opens on a document link and inside a room link", async ({
    browser,
    page,
  }) => {
    test.setTimeout(900_000);
    const { email, workspaceId } = await provisionCoreWorkspace(page);
    const ownerId = await getAuthUserIdByEmail(email);
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Sprint 2 engine files room"),
    });

    await uploadDocumentsViaModal(
      page,
      FILES.map(({ file }) => path.join(FOLDER, file)),
    );
    await uploadDocumentsViaModal(
      page,
      FILES.map(({ file }) => path.join(FOLDER, file)),
      {
        destinationUrl: `/data-rooms/${room.id}/documents`,
        uploadButtonGuide: "data-room-upload-button",
      },
    );

    const documents = new Map<string, DocumentRow>();
    const roomDocuments = new Map<string, DocumentRow>();
    for (const { file } of FILES) {
      const document = await waitForDocumentByTitle({
        workspaceId,
        title: file,
        dataRoomId: null,
      });
      documents.set(
        file,
        await waitForDocumentConversionStatus({
          documentId: document.id,
          workspaceId,
          conversionStatus: "completed",
          timeoutMs: 120_000,
        }),
      );
      const roomDocument = await waitForDocumentByTitle({
        workspaceId,
        title: file,
        dataRoomId: room.id,
      });
      roomDocuments.set(
        file,
        await waitForDocumentConversionStatus({
          documentId: roomDocument.id,
          workspaceId,
          conversionStatus: "completed",
          timeoutMs: 120_000,
        }),
      );
    }

    const roomLink = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Sprint 2 engine files room link"),
      can_download: false,
      apply_watermark: false,
    });

    const viewer = await browser.newContext();
    try {
      const viewerEmail = uniqueEmail("engine-files");
      const baselineMessageId = await getNewestMailpitMessageId({
        to: viewerEmail,
        subjectIncludes: "Verification Code",
      });
      const sinceMs = Date.now();
      const send = await viewer.request.post("/api/public/links/otp", {
        data: {
          action: "send",
          linkId: roomLink.id,
          dataRoomId: room.id,
          email: viewerEmail,
        },
      });
      expect(send.status()).toBe(200);
      const code = await waitForOtpCode({
        to: viewerEmail,
        sinceMs,
        subjectIncludes: "Verification Code",
        baselineMessageId,
      });
      const verify = await viewer.request.post("/api/public/links/otp", {
        data: {
          action: "verify",
          linkId: roomLink.id,
          dataRoomId: room.id,
          email: viewerEmail,
          code,
        },
      });
      expect(verify.status()).toBe(200);

      for (const { kind, file } of FILES) {
        const document = documents.get(file);
        const roomDocument = roomDocuments.get(file);
        if (!document || !roomDocument) throw new Error(`Missing ${kind}`);

        await test.step(`${kind}: document link`, async () => {
          const link = await insertLink({
            workspace_id: workspaceId,
            document_id: document.id,
            created_by: ownerId,
            name: uniqueName(`Sprint 2 engine files ${kind}`),
            can_download: false,
            apply_watermark: false,
          });
          await verifyPublicDocumentEmail({
            request: viewer.request,
            linkId: link.id,
            documentId: document.id,
            email: viewerEmail,
          });
          const documentPage = await viewer.newPage();
          try {
            await documentPage.goto(`/d/${document.id}/${link.id}`, {
              waitUntil: "domcontentloaded",
            });
            await expectFirstPageDrawn(documentPage);
          } finally {
            await documentPage.close();
          }
        });

        await test.step(`${kind}: inside a room link`, async () => {
          const roomPage = await viewer.newPage();
          try {
            await roomPage.goto(
              `/r/${room.id}/${roomLink.id}/${roomDocument.id}`,
              { waitUntil: "domcontentloaded" },
            );
            await expectFirstPageDrawn(roomPage);
          } finally {
            await roomPage.close();
          }
        });
      }
    } finally {
      await viewer.close();
    }
  });
});
