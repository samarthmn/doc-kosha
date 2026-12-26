import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import type { Database } from "../../src/types/generated/supabase";
import { dismissCookieBannerIfPresent } from "./helpers/cookies";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";

// Names in an upload: a new folder's files are new, a repeated name in one
// upload gets a number, a used name is replaced or kept as the person chooses,
// a used folder name is explained, and an upload that ends after the person
// came back to Documents shows up by itself.

const db = () => {
  const env = getE2EEnv();
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
};

const pdf = async (pages: number): Promise<Buffer> => {
  const document = await PDFDocument.create();
  for (let page = 0; page < pages; page += 1) document.addPage([612, 792]);
  return Buffer.from(await document.save());
};

const documentsOf = async (workspaceId: string) => {
  const { data, error } = await db()
    .from("documents")
    .select("id, title, folder_id, storage_path")
    .eq("workspace_id", workspaceId)
    .order("title");
  expect(error).toBeNull();
  return data ?? [];
};

const openUploadDialog = async (page: Page): Promise<Locator> => {
  const dialog = page.locator('[data-guide="documents-upload-modal"]');
  await expect(async () => {
    if (await dialog.isVisible()) return;
    await page.locator('[data-guide="documents-upload-button"]').click();
    await expect(dialog).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
  return dialog;
};

const startUpload = (dialog: Locator) =>
  dialog.locator('[data-guide="documents-upload-start"]').click();

test.describe("Upload names @upload-names", () => {
  let scratch = "";

  test.beforeEach(async () => {
    const root = path.join(process.cwd(), "tmp");
    await mkdir(root, { recursive: true });
    scratch = await mkdtemp(path.join(root, "e2e-upload-names-"));
  });
  test.afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  test("every uploaded file is kept and listed, and none replaces another by itself", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const { workspaceId } = await provisionCoreWorkspace(page);
    await page.goto("/documents", { waitUntil: "domcontentloaded" });
    await dismissCookieBannerIfPresent(page);

    // Two files with one name in one upload.
    const nda = (buffer: Buffer) => ({
      name: "NDA.pdf",
      mimeType: "application/pdf",
      buffer,
    });
    let dialog = await openUploadDialog(page);
    const filesInput = dialog.locator('input[type="file"]').first();
    await filesInput.setInputFiles(nda(await pdf(1)));
    await filesInput.setInputFiles(nda(await pdf(2)));
    await startUpload(dialog);
    await expect(dialog).toBeHidden({ timeout: 60_000 });
    for (const title of ["NDA.pdf", "NDA (1).pdf"]) {
      await expect(
        page
          .getByRole("main")
          .getByText(title, { exact: true })
          .filter({ visible: true })
          .first(),
      ).toBeVisible({ timeout: 90_000 });
    }
    const before = await documentsOf(workspaceId);
    expect(before.map((row) => row.title).sort()).toEqual([
      "NDA (1).pdf",
      "NDA.pdf",
    ]);

    // A new folder with a file of the same name: no review, nothing replaced.
    const folder = path.join(scratch, "Contracts");
    await mkdir(folder);
    await writeFile(path.join(folder, "NDA.pdf"), await pdf(3));
    dialog = await openUploadDialog(page);
    await dialog.locator('input[type="file"]').nth(1).setInputFiles(folder);
    await startUpload(dialog);
    await expect(dialog).toBeHidden({ timeout: 60_000 });
    await expect(page.getByText("Review duplicate filenames")).toHaveCount(0);
    await expect
      .poll(async () => (await documentsOf(workspaceId)).length, {
        timeout: 90_000,
      })
      .toBe(3);
    const after = await documentsOf(workspaceId);
    for (const row of before) expect(after).toContainEqual(row);
    await expect(
      page
        .getByRole("main")
        .getByText("Contracts", { exact: true })
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 30_000 });

    // A used name in the same folder: Replace is selected, and the document
    // keeps its id with the new file.
    const review = page.getByRole("dialog", {
      name: "Review duplicate filenames",
    });
    const topNda = (rows: typeof after) =>
      rows.find((row) => row.title === "NDA.pdf" && row.folder_id === null)!;
    const firstNda = topNda(after);
    dialog = await openUploadDialog(page);
    await dialog
      .locator('input[type="file"]')
      .first()
      .setInputFiles(nda(await pdf(4)));
    await startUpload(dialog);
    await expect(review.getByText(/^Existing: NDA\.pdf in /)).toBeVisible({
      timeout: 60_000,
    });
    await expect(review.getByText(/^Updated /)).toBeVisible();
    await review.getByRole("button", { name: "Continue upload" }).click();
    await expect(dialog).toBeHidden({ timeout: 60_000 });
    await expect
      .poll(async () => topNda(await documentsOf(workspaceId)).storage_path, {
        timeout: 90_000,
      })
      .not.toBe(firstNda.storage_path);
    const replaced = await documentsOf(workspaceId);
    expect(replaced).toHaveLength(after.length);
    expect(topNda(replaced).id).toBe(firstNda.id);
    for (const row of after.filter((entry) => entry.id !== firstNda.id)) {
      expect(replaced).toContainEqual(row);
    }

    // Keep Existing skips that file; the rest of the upload is stored.
    dialog = await openUploadDialog(page);
    await dialog
      .locator('input[type="file"]')
      .first()
      .setInputFiles([
        nda(await pdf(5)),
        { ...nda(await pdf(1)), name: "Other.pdf" },
      ]);
    await startUpload(dialog);
    await expect(review).toBeVisible({ timeout: 60_000 });
    await review
      .getByRole("button", { name: "Keep Existing", exact: true })
      .click();
    await review.getByRole("button", { name: "Continue upload" }).click();
    await expect(dialog).toBeHidden({ timeout: 60_000 });
    await expect
      .poll(
        async () =>
          (await documentsOf(workspaceId)).some(
            (row) => row.title === "Other.pdf",
          ),
        { timeout: 90_000 },
      )
      .toBe(true);
    const kept = await documentsOf(workspaceId);
    expect(kept).toHaveLength(replaced.length + 1);
    for (const row of replaced) expect(kept).toContainEqual(row);

    // A folder name that is used already.
    await page.getByRole("button", { name: "New folder" }).click();
    const nameInput = page
      .getByPlaceholder("New folder name")
      .and(page.locator(":visible"));
    await nameInput.fill("contracts");
    await nameInput.press("Enter");
    await expect(
      page.getByText(
        "A folder with this name already exists in this location.",
      ),
    ).toBeVisible();
    await expect(nameInput).toHaveValue("contracts");
    await nameInput.press("Escape");

    // Leave Documents while a file is finishing, and come back.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/documents/finish-upload", async (route) => {
      await held;
      await route.continue();
    });
    dialog = await openUploadDialog(page);
    const finishing = page.waitForRequest("**/api/documents/finish-upload");
    await dialog
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ ...nda(await pdf(1)), name: "Late.pdf" });
    await startUpload(dialog);
    await finishing;
    const navigation = page
      .getByRole("navigation", { name: "Primary" })
      .and(page.locator(":visible"));
    await navigation.getByRole("link", { name: "Data Rooms" }).click();
    await expect(page).toHaveURL(/\/data-rooms/);
    await navigation.getByRole("link", { name: "Documents" }).click();
    await expect(page).toHaveURL(/\/documents/);
    const list = page.getByRole("main");
    await expect(
      list
        .getByText("NDA.pdf", { exact: true })
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(list.getByText("Late.pdf", { exact: true })).toHaveCount(0);
    release();
    await expect(
      list
        .getByText("Late.pdf", { exact: true })
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 90_000 });
  });
});
