// The review of suggested regions asks before it removes whole pictures and,
// as a second question, before it saves a file that may still hold a copy of
// what was removed. A yes counts only for what the question named: when the
// approved areas change while a question is open, it is asked again and nothing
// is saved in between.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib";
import { waitForDocumentByTitle } from "./helpers/db";
import { uploadDocumentViaModal } from "./helpers/documents";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";

const SUGGESTIONS = "/api/documents/redaction/suggestions";
// In top-left percent of a 612 x 792 pt page.
const NAME = { left: 10, top: 7, width: 40, height: 4 };
const ACCOUNT = { left: 10, top: 22, width: 40, height: 4 };
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Two pages with a number on a picture; the first also has a mail link. */
const writeLetter = async (filePath: string) => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const picture = await pdf.embedPng(PIXEL);
  for (const isFirst of [true, false]) {
    const page = pdf.addPage([612, 792]);
    page.drawText(isFirst ? "Priya Sharma" : "Second page", {
      x: 72,
      y: 720,
      size: 14,
      font,
    });
    page.drawImage(picture, { x: 60, y: 580, width: 400, height: 50 });
    page.drawText("7401 9385 26", { x: 72, y: 600, size: 14, font });
    page.drawText("Write to the buyer", { x: 72, y: 400, size: 14, font });
    if (!isFirst) continue;
    const link = pdf.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [72, 395, 190, 415],
      Border: [0, 0, 0],
      A: {
        S: "URI",
        URI: PDFString.of("mailto:priya.sharma@example.test"),
      },
    });
    page.node.set(
      PDFName.of("Annots"),
      pdf.context.obj([pdf.context.register(link)]),
    );
  }
  await writeFile(filePath, await pdf.save());
};

test("the redaction review asks both questions, and asks again when the areas changed @core", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const env = getE2EEnv();
  const svc = createClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  const scratchRoot = path.join(process.cwd(), "tmp");
  await mkdir(scratchRoot, { recursive: true });
  const directory = await mkdtemp(path.join(scratchRoot, "e2e-questions-"));
  try {
    const { workspaceId } = await provisionCoreWorkspace(page);
    const title = "letter.pdf";
    await writeLetter(path.join(directory, title));
    await uploadDocumentViaModal(page, path.join(directory, title));
    const document = await waitForDocumentByTitle({
      workspaceId,
      title,
      dataRoomId: null,
    });
    const currentPath = async () => {
      const { data, error } = await svc
        .from("documents")
        .select("storage_path")
        .eq("id", document.id)
        .single();
      expect(error).toBeNull();
      return data?.storage_path as string;
    };

    const listed = await page.request.get(
      `${SUGGESTIONS}?workspaceId=${workspaceId}&documentId=${document.id}`,
    );
    const { versionRef } = (await listed.json()) as { versionRef: string };
    const submitted = await page.request.post(SUGGESTIONS, {
      data: {
        action: "submit",
        workspaceId,
        documentId: document.id,
        versionRef,
        suggestions: [
          { pageIndex: 0, region: NAME, label: "Name" },
          { pageIndex: 0, region: ACCOUNT, label: "First account" },
          { pageIndex: 1, region: ACCOUNT, label: "Second account" },
        ],
      },
    });
    expect(submitted.status(), await submitted.text()).toBeLessThan(300);
    const { setId, suggestions } = (await submitted.json()) as {
      setId: string;
      suggestions: Array<{ id: string; label: string }>;
    };

    await page.goto(`/documents/redaction/${document.id}`, {
      waitUntil: "domcontentloaded",
    });
    for (const label of ["Name", "First account"]) {
      await page
        .getByRole("button", { name: `Approve "${label}"`, exact: true })
        .click({ timeout: 45_000 });
      await expect(
        page.getByRole("button", {
          name: `Undo the review of "${label}"`,
          exact: true,
        }),
      ).toBeVisible();
    }
    await page
      .getByRole("button", { name: "Apply 2 approved suggestions" })
      .click();
    await page.getByRole("button", { name: "Apply and replace" }).click();

    const pictures = page.getByRole("alertdialog", {
      name: "Remove whole pictures?",
    });
    await expect(pictures).toContainText("picture on page 1,", {
      timeout: 45_000,
    });
    await expect(pictures).not.toContainText("The approved areas changed");

    // Somebody else approves an area on the second page meanwhile.
    const second = suggestions.find(({ label }) => label === "Second account");
    const approved = await page.request.post(SUGGESTIONS, {
      data: {
        action: "review",
        workspaceId,
        suggestionId: second?.id,
        state: "approved",
      },
    });
    expect(approved.status(), await approved.text()).toBeLessThan(300);

    await pictures
      .getByRole("button", { name: "Remove pictures and replace" })
      .click();
    await expect(pictures).toContainText(
      "The approved areas changed while you were asked.",
      { timeout: 45_000 },
    );
    await expect(pictures).toContainText("pages 1–2");
    expect(await currentPath()).toBe(document.storage_path);

    // A page from before the questions had names sends a bare yes.
    const bare = await page.request.post(SUGGESTIONS, {
      data: {
        action: "apply",
        workspaceId,
        setId,
        versionRef,
        confirmPictures: true,
        acceptWarnings: true,
      },
    });
    expect(bare.status()).toBe(409);
    expect(await bare.json()).toMatchObject({
      code: "PICTURE_WILL_BE_REMOVED",
      pages: [0, 1],
    });
    expect(await currentPath()).toBe(document.storage_path);

    await pictures
      .getByRole("button", { name: "Remove pictures and replace" })
      .click();
    const result = page.getByRole("alertdialog", {
      name: "Review redaction result",
    });
    await expect(result).toBeVisible({ timeout: 45_000 });
    await expect(result).not.toContainText("The approved areas changed");
    expect(await currentPath()).toBe(document.storage_path);

    await result.getByRole("button", { name: "Save anyway" }).click();
    await expect
      .poll(currentPath, { timeout: 45_000 })
      .not.toBe(document.storage_path);
    const versions = await svc
      .from("document_versions")
      .select("storage_path")
      .eq("document_id", document.id);
    expect(versions.error).toBeNull();
    // Saved once: only the file it started from is in the history.
    expect(versions.data).toEqual([{ storage_path: document.storage_path }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
