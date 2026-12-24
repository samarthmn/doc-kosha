// Pre-AI (DK-82) F5, items 18 and 21: two approved redaction sets for the
// same version are applied at the same moment, with the workspace keeping its
// default one previous version. One apply wins and saves a new current file;
// the other is refused as out of date. The file both started from must stay
// in the version history, once. Applying checks the redacted text, which needs a
// DocYantra build newer than the locked release, so this is tagged @engine.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { waitForDocumentByTitle } from "./helpers/db";
import { uploadDocumentViaModal } from "./helpers/documents";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";

const SUGGESTIONS = "/api/documents/redaction/suggestions";
// The first text line (y = 720 pt on a 792 pt page), in top-left percent.
const REGION = { left: 8, top: 7, width: 84, height: 6 };
const ROUNDS = 3;

const service = () => {
  const env = getE2EEnv();
  return createClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
};

const writeContract = async (filePath: string, round: number) => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  page.drawText(`Account number 4417 1234 5678 911${round}`, {
    x: 72,
    y: 720,
    size: 14,
    font,
  });
  page.drawText("Terms follow below.", { x: 72, y: 680, size: 14, font });
  await writeFile(filePath, await pdf.save());
};

/** Submits one suggestion for the version and approves it; returns the set. */
const approvedSet = async (
  page: Page,
  workspaceId: string,
  documentId: string,
  versionRef: string,
  label: string,
): Promise<string> => {
  const submitted = await page.request.post(SUGGESTIONS, {
    data: {
      action: "submit",
      workspaceId,
      documentId,
      versionRef,
      suggestions: [{ pageIndex: 0, region: REGION, label }],
    },
  });
  expect(submitted.status(), await submitted.text()).toBeLessThan(300);
  const body = (await submitted.json()) as {
    setId: string;
    suggestions: Array<{ id: string }>;
  };
  const reviewed = await page.request.post(SUGGESTIONS, {
    data: {
      action: "review",
      workspaceId,
      suggestionId: body.suggestions[0].id,
      state: "approved",
    },
  });
  expect(reviewed.status(), await reviewed.text()).toBeLessThan(300);
  return body.setId;
};

test("two redaction applies on one version at the same moment keep the previous version once (DK-82 F5) @engine", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const scratchRoot = path.join(process.cwd(), "tmp");
  await mkdir(scratchRoot, { recursive: true });
  const directory = await mkdtemp(
    path.join(scratchRoot, "e2e-redaction-race-"),
  );
  const svc = service();
  try {
    const { workspaceId } = await provisionCoreWorkspace(page);
    const settings = await svc
      .from("workspace_document_version_settings")
      .select("max_previous_versions")
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    // No row means the default, one previous version.
    expect(settings.data?.max_previous_versions ?? 1).toBe(1);

    for (let round = 1; round <= ROUNDS; round += 1) {
      const title = `race-${round}.pdf`;
      const filePath = path.join(directory, title);
      await writeContract(filePath, round);
      await uploadDocumentViaModal(page, filePath);
      const document = await waitForDocumentByTitle({
        workspaceId,
        title,
        dataRoomId: null,
      });
      const original = document.storage_path;

      const listed = await page.request.get(
        `${SUGGESTIONS}?workspaceId=${workspaceId}&documentId=${document.id}`,
      );
      expect(listed.status(), await listed.text()).toBe(200);
      const { versionRef } = (await listed.json()) as { versionRef: string };

      const first = await approvedSet(
        page,
        workspaceId,
        document.id,
        versionRef,
        "Account A",
      );
      const second = await approvedSet(
        page,
        workspaceId,
        document.id,
        versionRef,
        "Account B",
      );

      const apply = (setId: string) =>
        page.request.post(SUGGESTIONS, {
          data: { action: "apply", workspaceId, setId, versionRef },
        });
      const answers = await Promise.all([apply(first), apply(second)]);
      const statuses = answers.map((answer) => answer.status()).sort();
      const bodies = await Promise.all(answers.map((answer) => answer.text()));
      expect(statuses, `round ${round}: ${bodies.join(" | ")}`).toEqual([
        200, 409,
      ]);
      const refused = bodies.find((text) => text.includes("VERSION_CHANGED"));
      expect(
        refused,
        `round ${round}: the loser is not VERSION_CHANGED`,
      ).toBeTruthy();

      const current = await svc
        .from("documents")
        .select("storage_path")
        .eq("id", document.id)
        .single();
      expect(current.data?.storage_path).not.toBe(original);

      const versions = await svc
        .from("document_versions")
        .select("id,storage_path,state")
        .eq("document_id", document.id);
      expect(versions.error).toBeNull();
      const available = (versions.data ?? []).filter(
        (row) => row.state === "available",
      );
      expect(
        available.map((row) => row.storage_path),
        `round ${round}: the starting file is not in the history once`,
      ).toEqual([original]);
      // Nothing extra was archived and then pruned or removed.
      expect(
        versions.data ?? [],
        `round ${round}: ${JSON.stringify(versions.data)}`,
      ).toHaveLength(1);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
