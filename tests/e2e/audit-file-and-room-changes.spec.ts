import { expect, test } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { DATA_ROOM_STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
} from "./helpers/db";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// Pre-AI: restoring a version asks first, since it can bring back content a
// redaction hid, and the owner's audit log shows the redaction, the restore
// and a room's new name.

const makePdf = async (text: string): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText(text, { x: 72, y: 700, size: 14 });
  return pdf.save();
};

test("restoring a version asks first; the audit log shows the redaction, the restore and the room's new name", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { email, workspaceId } = await provisionCoreWorkspace(page);
  const userId = await getAuthUserIdByEmail(email);
  const room = await insertDataRoom({
    workspaceId,
    userId,
    name: uniqueName("Before"),
  });
  const folder = `workspaces/${workspaceId}/data-rooms/${room.id}/folders/root`;
  const original = `${folder}/${crypto.randomUUID()}.pdf`;
  const redacted = `${folder}/${crypto.randomUUID()}.pdf`;
  const redactedBytes = await makePdf("Account number hidden");
  await putTestObject(
    { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: original },
    await makePdf("Account number 4417"),
  );
  await putTestObject(
    { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: redacted },
    redactedBytes,
  );
  const document = await insertDocumentFixture({
    workspaceId,
    createdBy: userId,
    title: "Contract.pdf",
    storagePath: original,
    dataRoomId: room.id,
  });

  // The request the redaction studio sends to save over the document.
  const saved = await page.request.post("/api/documents/versioning/replace", {
    data: {
      workspaceId,
      documentId: document.id,
      uploaded: {
        storagePath: redacted,
        conversionStatus: "completed",
        sizeBytes: redactedBytes.byteLength,
        numPages: 1,
        title: "Contract.pdf",
        fileType: "pdf",
        folderId: null,
        dataRoomId: room.id,
      },
      idempotencyKey: `redact:${document.id}`,
      reason: "redaction",
      expectedStoragePath: original,
    },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  const restores: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/documents/versioning/restore")) {
      restores.push(request.url());
    }
  });
  await page.goto(`/data-rooms/${room.id}/documents/view/${document.id}`);
  const restore = page.getByRole("button", { name: "Restore", exact: true });
  const dialog = page.getByRole("alertdialog", {
    name: "Restore this version?",
  });
  await restore.click();
  await expect(dialog).toContainText("content becomes visible again");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(restores, "nothing is restored before the answer").toEqual([]);

  await restore.click();
  await dialog.getByRole("button", { name: "Restore version" }).click();
  await expect(page.getByText("Version restored")).toBeVisible();
  await expect(dialog).toBeHidden();
  expect(restores).toHaveLength(1);

  const newName = uniqueName("After");
  await page.goto("/data-rooms");
  await page
    .getByRole("button", { name: /^(Open actions|Actions for )/ })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Edit details" }).click();
  await page.locator("#data-room-name").fill(newName);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Data room updated")).toBeVisible();

  await page.goto(`/data-rooms/${room.id}/audit-log`);
  const list = page.getByRole("list", { name: "Audit entries" });
  // One entry each. A closed entry holds its action twice: title and details.
  const entries = (action: string) =>
    list.getByRole("listitem").filter({ hasText: action });
  await expect(entries("Redacted document")).toHaveCount(1);
  await expect(entries("Restored document version")).toHaveCount(1);
  await expect(entries("Updated data room")).toHaveCount(1);
  await expect(entries("Renamed document")).toHaveCount(0);
  await expect(entries("Updated data room")).toContainText(newName);
});
