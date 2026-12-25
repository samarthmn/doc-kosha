import { expect, test, type Page } from "@playwright/test";
import { waitForDocumentByTitle } from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import { createRotatedRedactionFixture } from "./helpers/pdf-fixtures";
import { provisionCoreWorkspace } from "./helpers/provision";
import { selectTargetText } from "./helpers/redaction";

// Two windows open the same file in the redaction studio. The first save
// replaces it; the second is refused and asks for a reload, so the document
// keeps the first redaction. A rename made meanwhile stays.

const openStudio = async (page: Page, documentId: string): Promise<void> => {
  await page.goto(`/documents/redaction/${documentId}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator('[data-dk-pdf-state="ready"]')).toBeVisible({
    timeout: 45_000,
  });
  await page.bringToFront();
  await selectTargetText(page);
};

const replaceCurrentDocument = async (page: Page): Promise<void> => {
  await page.bringToFront();
  await page
    .getByRole("button", { name: "Apply redaction", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Replace current document", exact: true })
    .click();
};

test("the second of two redactions of the same file asks for a reload @core", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const fixture = await createRotatedRedactionFixture();
  try {
    const { workspaceId } = await provisionCoreWorkspace(page);
    await uploadDocumentsViaModal(page, [fixture.rotatedPath]);
    const original = await waitForDocumentByTitle({
      workspaceId,
      title: "rotated.pdf",
      dataRoomId: null,
    });

    const second = await page.context().newPage();
    await openStudio(page, original.id);
    await openStudio(second, original.id);

    const renamed = await page.request.post("/api/documents/rename", {
      data: { documentId: original.id, newBaseName: "Renamed meanwhile" },
    });
    expect(renamed.status(), await renamed.text()).toBe(200);

    await replaceCurrentDocument(page);
    // The engine may report that it removed more than the selection.
    const confirm = page
      .getByRole("dialog", { name: "Review redaction result" })
      .getByRole("button", { name: "Confirm", exact: true });
    const viewUrl = /\/documents\/view\/[a-f0-9-]+$/;
    await expect(async () => {
      if (await confirm.isVisible()) await confirm.click();
      expect(page.url()).toMatch(viewUrl);
    }).toPass({ timeout: 60_000 });

    const saved = await waitForDocumentByTitle({
      workspaceId,
      title: "Renamed meanwhile.pdf",
      dataRoomId: null,
    });
    expect(saved.id).toBe(original.id);
    expect(saved.storage_path).not.toBe(original.storage_path);

    await replaceCurrentDocument(second);
    await expect(
      second
        .locator("#main-content")
        .getByRole("alert")
        .filter({ hasText: "Reload the page" }),
    ).toBeVisible({ timeout: 45_000 });
    await expect(
      second.getByRole("button", { name: "Apply redaction", exact: true }),
    ).toBeDisabled();

    const after = await waitForDocumentByTitle({
      workspaceId,
      title: "Renamed meanwhile.pdf",
      dataRoomId: null,
    });
    expect(after.storage_path).toBe(saved.storage_path);

    await second.getByRole("button", { name: "Reload page" }).click();
    await expect(second.getByText("No redactions yet")).toBeVisible({
      timeout: 45_000,
    });
  } finally {
    await fixture.cleanup();
  }
});
