// All suggestions of one kind are approved in one step, and applying them
// removes exactly these places: every other word of the file stays readable.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { waitForDocumentByTitle } from "./helpers/db";
import { uploadDocumentViaModal } from "./helpers/documents";
import { provisionCoreWorkspace } from "./helpers/provision";
import { readTestObject } from "./helpers/storage";

const SUGGESTIONS = "/api/documents/redaction/suggestions";
/** On a page of 792 points: the text and its area from the top, in percent. */
const LINES = [
  { page: 0, y: 720, text: "Account 4417 1234 5678", label: "Account number" },
  { page: 0, y: 660, text: "Contact Mira Holt", label: "Name" },
  { page: 0, y: 600, text: "The price is fixed", label: null },
  { page: 1, y: 720, text: "Account 9921 8876 5543", label: "Account number" },
  { page: 1, y: 660, text: "Terms follow below", label: null },
] as const;

const pageTexts = async (bytes: Uint8Array): Promise<string[]> => {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = await getDocument({ data: bytes }).promise;
  const texts: string[] = [];
  for (let page = 1; page <= pdf.numPages; page += 1) {
    const { items } = await (await pdf.getPage(page)).getTextContent();
    texts.push(items.map((item) => ("str" in item ? item.str : "")).join(" "));
  }
  await pdf.destroy();
  return texts;
};

test("approving one kind and applying it removes exactly those places @core", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const scratch = path.join(process.cwd(), "tmp");
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(path.join(scratch, "e2e-redaction-kind-"));
  try {
    const { workspaceId } = await provisionCoreWorkspace(page);
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const pages = [pdf.addPage([612, 792]), pdf.addPage([612, 792])];
    for (const { page: index, y, text } of LINES) {
      pages[index].drawText(text, { x: 72, y, size: 14, font });
    }
    const filePath = path.join(directory, "kinds.pdf");
    await writeFile(filePath, await pdf.save());
    await uploadDocumentViaModal(page, filePath);
    const find = () =>
      waitForDocumentByTitle({
        workspaceId,
        title: "kinds.pdf",
        dataRoomId: null,
      });
    const document = await find();

    const post = (data: object) =>
      page.request.post(SUGGESTIONS, { data: { workspaceId, ...data } });
    const listed = await page.request.get(
      `${SUGGESTIONS}?workspaceId=${workspaceId}&documentId=${document.id}`,
    );
    const { versionRef } = (await listed.json()) as { versionRef: string };
    const submitted = await post({
      action: "submit",
      documentId: document.id,
      versionRef,
      suggestions: LINES.flatMap(({ page: pageIndex, y, label }) =>
        label
          ? [
              {
                pageIndex,
                label,
                region: {
                  left: 8,
                  top: ((792 - y - 16) / 792) * 100,
                  width: 84,
                  height: 3,
                },
              },
            ]
          : [],
      ),
    });
    expect(submitted.status(), await submitted.text()).toBe(201);
    const { setId } = (await submitted.json()) as { setId: string };

    // Nothing is approved yet, so nothing can be applied.
    const early = await post({ action: "apply", setId, versionRef });
    expect(early.status(), await early.text()).toBe(400);
    const reviewed = await post({
      action: "review-kind",
      setId,
      label: "Account number",
      state: "approved",
    });
    expect(reviewed.status(), await reviewed.text()).toBe(200);
    const { set } = (await reviewed.json()) as {
      set: { suggestions: { label: string; state: string }[] };
    };
    expect(set.suggestions.map(({ label, state }) => [label, state])).toEqual([
      ["Account number", "approved"],
      ["Name", "pending"],
      ["Account number", "approved"],
    ]);

    const applied = await post({ action: "apply", setId, versionRef });
    expect(applied.status(), await applied.text()).toBe(200);
    const current = await find();
    expect(current.storage_path).not.toBe(document.storage_path);
    const texts = await pageTexts(
      await readTestObject({
        logicalBucket: "documents",
        path: current.storage_path,
      }),
    );
    for (const { page: index, text, label } of LINES) {
      if (label === "Account number") {
        for (const word of text.split(" ").slice(1)) {
          expect(texts[index]).not.toContain(word);
        }
      } else {
        expect(texts[index]).toContain(text);
      }
    }

    // The set belongs to the file before, and cannot be used again.
    for (const again of [
      { action: "apply", setId, versionRef },
      { action: "review-kind", setId, label: "Name", state: "approved" },
    ]) {
      expect((await post(again)).status()).toBe(409);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
