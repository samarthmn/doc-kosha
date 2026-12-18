import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import bcrypt from "bcryptjs";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import {
  getAuthUserIdByEmail,
  insertDocumentFixture,
  insertLink,
  setDocumentConversionState,
  setLinkPasswordHash,
  type DocumentRow,
} from "./helpers/db";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

const PNG_SOURCE = "public/assets/blog-placeholder.png";

const resolve = async (
  request: APIRequestContext,
  linkId: string,
  documentId: string,
  password?: string,
) => {
  const res = await request.post("/api/public/links/resolve", {
    data: { linkId, documentId, password },
  });
  const body = (await res.json().catch(() => ({}))) as { code?: string };
  return { status: res.status(), code: body.code };
};

const fetchFileStatus = async (
  request: APIRequestContext,
  linkId: string,
  documentId: string,
): Promise<number> => {
  const params = new URLSearchParams({ linkId, documentId });
  const res = await request.get(`/api/public/links/file?${params}`, {
    maxRedirects: 0,
  });
  return res.status();
};

test.describe("Share link fixes", () => {
  let ownerContext: BrowserContext | undefined;
  let ownerPage: Page;
  let ownerId: string;
  let workspaceId: string;
  let pngDocument: DocumentRow;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    ownerContext = await browser.newContext();
    ownerPage = await ownerContext.newPage();
    const workspace = await provisionCoreWorkspace(ownerPage);
    workspaceId = workspace.workspaceId;
    ownerId = await getAuthUserIdByEmail(workspace.email);

    const storagePath = `${workspaceId}/share-link-fixes/${randomUUID()}.png`;
    const bytes = new Uint8Array(await readFile(PNG_SOURCE));
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      bytes,
    );
    pngDocument = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "share-link-fixes.png",
      storagePath,
      fileType: "png",
      sizeBytes: bytes.length,
    });
  });

  test.afterAll(async () => {
    await ownerContext?.close();
  });

  test("a viewer who opened a link before it got a password must enter the password", async ({
    browser,
  }) => {
    const link = await insertLink({
      workspace_id: workspaceId,
      document_id: pngDocument.id,
      created_by: ownerId,
      name: uniqueName("Password added later"),
      apply_watermark: false,
      screenshot_protection: false,
    });

    const viewer = await browser.newContext();
    try {
      // The viewer opens the link while it has no password.
      expect(
        (await resolve(viewer.request, link.id, pngDocument.id)).status,
      ).toBe(200);
      expect(
        await fetchFileStatus(viewer.request, link.id, pngDocument.id),
      ).not.toBe(401);

      // The owner turns on password protection.
      await setLinkPasswordHash(link.id, await bcrypt.hash("first-secret", 10));

      // The same viewer reloads: the password is now required, and the
      // earlier session no longer serves the file.
      expect(await resolve(viewer.request, link.id, pngDocument.id)).toEqual({
        status: 401,
        code: "PASSWORD_REQUIRED",
      });
      expect(
        await fetchFileStatus(viewer.request, link.id, pngDocument.id),
      ).toBe(401);

      // The right password lets the viewer back in.
      expect(
        (await resolve(viewer.request, link.id, pngDocument.id, "first-secret"))
          .status,
      ).toBe(200);
      expect(
        (await resolve(viewer.request, link.id, pngDocument.id)).status,
      ).toBe(200);

      // Changing the password asks again, even of a viewer who knew the old one.
      await setLinkPasswordHash(
        link.id,
        await bcrypt.hash("second-secret", 10),
      );
      expect(await resolve(viewer.request, link.id, pngDocument.id)).toEqual({
        status: 401,
        code: "PASSWORD_REQUIRED",
      });
      expect(
        await fetchFileStatus(viewer.request, link.id, pngDocument.id),
      ).toBe(401);
    } finally {
      await viewer.close();
    }
  });

  test("New Link opens the editor at once for a PNG opened before its processing finished", async () => {
    const storagePath = `${workspaceId}/share-link-fixes/${randomUUID()}.png`;
    const bytes = new Uint8Array(await readFile(PNG_SOURCE));
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      bytes,
    );
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: `new-link-${randomUUID().slice(0, 8)}.png`,
      storagePath,
      fileType: "png",
      sizeBytes: bytes.length,
    });

    // The owner opens the upload while it is still being processed...
    await setDocumentConversionState({
      documentId: document.id,
      workspaceId,
      convertedStoragePath: null,
      conversionStatus: "pending",
    });
    await ownerPage.goto(`/documents/view/${document.id}`, {
      waitUntil: "domcontentloaded",
    });
    // ...and processing finishes while the page stays open.
    await setDocumentConversionState({
      documentId: document.id,
      workspaceId,
      convertedStoragePath: null,
      conversionStatus: "completed",
    });

    // A processing request can be slow (a cold route on the dev server, a
    // busy queue). Opening the editor must not wait for one.
    const conversionRequests: string[] = [];
    await ownerPage.route("**/api/convert/document", async (route) => {
      conversionRequests.push(route.request().postData() ?? "");
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      await route.continue().catch(() => undefined);
    });

    try {
      const shareTab = ownerPage.getByRole("tab", { name: "Share" });
      await expect(shareTab).toBeEnabled({ timeout: 30_000 });
      await shareTab.click();
      await expect(ownerPage).toHaveURL(/\/share$/);
      await expect(ownerPage.getByText("No links yet")).toBeVisible();

      await ownerPage.locator('[data-guide="links-new-link-button"]').click();
      await expect(
        ownerPage.getByRole("dialog", { name: "Link editor" }),
      ).toBeVisible({ timeout: 5_000 });
      await expect(ownerPage).toHaveURL(/\/share\/create$/);
      // A finished PNG is never sent back for processing.
      expect(conversionRequests).toEqual([]);
    } finally {
      await ownerPage.unroute("**/api/convert/document");
    }
  });
});
