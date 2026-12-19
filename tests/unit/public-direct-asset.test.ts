import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  isViewerDisplayableOriginal,
  mayReleaseDirectAsset,
  resolvePublicDirectAssetSelection,
  type PublicDirectAssetDocument,
} from "@/server/publicDirectAssetSelection";

const baseDocument = {
  id: "document-1",
  storage_path: "workspaces/workspace-1/documents/source.docx",
  converted_storage_path:
    "workspaces/workspace-1/conversion-attempts/document-1/old.pdf",
  conversion_status: "completed",
  workspace_id: "workspace-1",
  data_room_id: null,
  file_type: "docx",
  size_bytes: 1024,
};

test("serves a converted object only after storage confirms it exists", async () => {
  const checkedPaths: string[] = [];
  let repairs = 0;

  const result = await resolvePublicDirectAssetSelection({
    document: baseDocument,
    requestedVariant: "converted",
    checkConverted: async (_bucket, path) => {
      checkedPaths.push(path);
      return "available";
    },
    repairMissingConverted: async () => {
      repairs += 1;
      return null;
    },
  });

  assert.equal(result?.variant, "converted");
  assert.equal(result?.path, baseDocument.converted_storage_path);
  assert.equal(result?.logicalBucket, "converted-documents");
  assert.deepEqual(checkedPaths, [baseDocument.converted_storage_path]);
  assert.equal(repairs, 0);
});

test("repairs a missing converted object and validates the replacement", async () => {
  const repairedDocument = {
    ...baseDocument,
    converted_storage_path:
      "workspaces/workspace-1/conversion-attempts/document-1/repaired.pdf",
  };
  const checkedPaths: string[] = [];
  let repairs = 0;

  const result = await resolvePublicDirectAssetSelection({
    document: baseDocument,
    requestedVariant: "converted",
    checkConverted: async (_bucket, path) => {
      checkedPaths.push(path);
      return path === repairedDocument.converted_storage_path
        ? "available"
        : "missing";
    },
    repairMissingConverted: async () => {
      repairs += 1;
      return repairedDocument;
    },
  });

  assert.equal(result?.variant, "converted");
  assert.equal(result?.path, repairedDocument.converted_storage_path);
  assert.deepEqual(checkedPaths, [
    baseDocument.converted_storage_path,
    repairedDocument.converted_storage_path,
  ]);
  assert.equal(repairs, 1);
});

test("falls back to the latest original when converted repair is not usable", async () => {
  const currentDocument = {
    ...baseDocument,
    storage_path: "workspaces/workspace-1/documents/replacement.docx",
    converted_storage_path: null,
    conversion_status: "in_progress",
    size_bytes: 2048,
  };

  const result = await resolvePublicDirectAssetSelection({
    document: baseDocument,
    requestedVariant: "converted",
    checkConverted: async () => "missing",
    repairMissingConverted: async () => currentDocument,
  });

  assert.equal(result?.variant, "original");
  assert.equal(result?.path, currentDocument.storage_path);
  assert.equal(result?.logicalBucket, "documents");
  assert.equal(result?.document.size_bytes, 2048);
});

test("does not repair on a non-missing storage failure", async () => {
  let repairs = 0;

  const result = await resolvePublicDirectAssetSelection({
    document: baseDocument,
    requestedVariant: "converted",
    checkConverted: async () => "unavailable",
    repairMissingConverted: async () => {
      repairs += 1;
      return null;
    },
  });

  assert.equal(result?.variant, "original");
  assert.equal(result?.path, baseDocument.storage_path);
  assert.equal(repairs, 0);
});

test("preserves original delivery when converted assets are disallowed", async () => {
  let checks = 0;

  const result = await resolvePublicDirectAssetSelection({
    document: baseDocument,
    requestedVariant: "converted",
    allowConverted: false,
    checkConverted: async () => {
      checks += 1;
      return "available";
    },
    repairMissingConverted: async () => null,
  });

  assert.equal(result?.variant, "original");
  assert.equal(result?.path, baseDocument.storage_path);
  assert.equal(checks, 0);
});

test("returns no direct asset when neither repaired nor original bytes exist", async () => {
  const result = await resolvePublicDirectAssetSelection({
    document: { ...baseDocument, storage_path: null },
    requestedVariant: "converted",
    checkConverted: async () => "missing",
    repairMissingConverted: async () => null,
  });

  assert.equal(result, null);
});

// Review round 1, F1 (ruling R17): a link with downloads off releases only
// originals the viewer shows itself (PDF, image, video, audio). An Office
// original, asked for directly or reached when the converted copy is missing,
// failed, pending or unavailable, would be a download, so it is refused.
type SelectionCase = {
  label: string;
  document: PublicDirectAssetDocument;
  requestedVariant: "original" | "converted";
  availability?: "available" | "missing" | "unavailable";
};

const selectAsset = (selection: SelectionCase) =>
  resolvePublicDirectAssetSelection({
    document: selection.document,
    requestedVariant: selection.requestedVariant,
    checkConverted: async () => selection.availability ?? "available",
    repairMissingConverted: async () => null,
  });

const officeOriginalCases: SelectionCase[] = [
  {
    label: "variant=original",
    document: baseDocument,
    requestedVariant: "original",
  },
  {
    label: "converted copy missing and not repaired",
    document: baseDocument,
    requestedVariant: "converted",
    availability: "missing",
  },
  {
    label: "conversion failed",
    document: {
      ...baseDocument,
      conversion_status: "failed",
      converted_storage_path: null,
    },
    requestedVariant: "converted",
  },
  {
    label: "conversion pending",
    document: {
      ...baseDocument,
      conversion_status: "pending",
      converted_storage_path: null,
    },
    requestedVariant: "converted",
  },
  {
    label: "converted copy unavailable in storage",
    document: baseDocument,
    requestedVariant: "converted",
    availability: "unavailable",
  },
];

test("a no-download link refuses an Office original on every path to it", async () => {
  for (const selection of officeOriginalCases) {
    const asset = await selectAsset(selection);
    assert.ok(asset, selection.label);
    assert.equal(asset.variant, "original", selection.label);
    assert.equal(asset.path, baseDocument.storage_path, selection.label);
    assert.equal(
      mayReleaseDirectAsset(asset, { canDownload: false }),
      false,
      selection.label,
    );
  }
});

test("a download link still gets the Office original", async () => {
  for (const selection of officeOriginalCases) {
    const asset = await selectAsset(selection);
    assert.ok(asset, selection.label);
    assert.equal(
      mayReleaseDirectAsset(asset, { canDownload: true }),
      true,
      selection.label,
    );
  }
});

test("a no-download link still gets the converted PDF and viewable originals", async () => {
  const converted = await selectAsset({
    label: "converted",
    document: baseDocument,
    requestedVariant: "converted",
  });
  assert.equal(converted?.variant, "converted");
  assert.equal(mayReleaseDirectAsset(converted!, { canDownload: false }), true);

  for (const [fileType, storagePath] of [
    ["pdf", "workspaces/workspace-1/documents/deck.pdf"],
    ["PDF", "workspaces/workspace-1/documents/deck.PDF"],
    ["png", "workspaces/workspace-1/documents/chart.png"],
    ["jpeg", "workspaces/workspace-1/documents/photo.jpg"],
    ["mp4", "workspaces/workspace-1/documents/demo.mp4"],
    ["mp3", "workspaces/workspace-1/documents/call.mp3"],
    [".webm", "workspaces/workspace-1/documents/clip.webm"],
  ] as const) {
    const asset = await selectAsset({
      label: fileType,
      document: {
        ...baseDocument,
        file_type: fileType,
        storage_path: storagePath,
        converted_storage_path: null,
        conversion_status: null,
      },
      requestedVariant: "original",
    });
    assert.equal(asset?.variant, "original", fileType);
    assert.equal(
      mayReleaseDirectAsset(asset!, { canDownload: false }),
      true,
      fileType,
    );
  }
});

test("only originals the viewer shows count as viewable", () => {
  const viewable = (file_type: string | null, storage_path: string | null) =>
    isViewerDisplayableOriginal({ file_type, storage_path });

  assert.equal(viewable("pdf", "a/b/deck.pdf"), true);
  assert.equal(viewable("pdf", "a/b/no-extension"), true);
  assert.equal(viewable(null, "a/b/deck.pdf"), true);
  assert.equal(viewable("webp", "a/b/image.webp"), true);
  assert.equal(viewable("wav", "a/b/sound.wav"), true);
  // Office and other download-only types.
  for (const type of ["docx", "pptx", "xlsx", "xlsm", "csv", "md", "doc"]) {
    assert.equal(viewable(type, `a/b/file.${type}`), false, type);
  }
  assert.equal(viewable("zip", "a/b/archive.zip"), false);
  assert.equal(viewable("txt", "a/b/notes.txt"), false);
  // A declared type and a stored extension that disagree, or neither known.
  assert.equal(viewable("pdf", "a/b/report.docx"), false);
  assert.equal(viewable("docx", "a/b/report.pdf"), false);
  assert.equal(viewable(null, "a/b/no-extension"), false);
  assert.equal(viewable("", null), false);
});

test("the file route refuses a forbidden original before it signs a URL", () => {
  const source = readFileSync(
    path.join(process.cwd(), "src/app/api/public/links/file/handler.ts"),
    "utf8",
  );
  const gate = source.search(
    /mayReleaseDirectAsset\(directAsset,\s*\{\s*canDownload:\s*linkSettings\.can_download === true,?\s*\}\)/,
  );
  assert.ok(gate > 0, "the route gates the direct asset on can_download");
  assert.ok(
    gate > source.indexOf("await resolvePublicDirectAsset({"),
    "the gate judges the asset the selection chose, fallback included",
  );
  assert.ok(
    gate < source.indexOf("await presignGetObject({"),
    "the gate runs before any URL is signed",
  );
  assert.match(source, /code: "DOWNLOADS_DISABLED"/);
});
