import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { WatermarkDefinition } from "@/lib/branding";
import { ALL_SUPPORTED_EXTENSIONS } from "@/lib/constants";
import {
  isAudioExtension,
  isImageExtension,
  isVideoExtension,
} from "@/lib/fileTypes";
import { buildWatermarkPayload } from "@/lib/watermarkPayload";
import {
  isWatermarkEligibleDocument,
  watermarkModeFor,
  watermarkModeForFileType,
} from "@/server/watermarkPolicy";

const readSource = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const WATERMARK_ROUTE = "src/app/api/public/links/watermark/handler.ts";
const LINK_SETTINGS_PANEL = "src/components/documents/LinkSettingsPanel.tsx";

// Copy O4, word for word.
const O4 =
  "PDF and Office files get the mark burned in. Images and video show it on screen, and their downloads are not marked. Audio has no mark.";

test("PDF and Office files keep the burned-in watermark", () => {
  for (const mimeType of [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ]) {
    assert.equal(watermarkModeFor(mimeType), "burned_in", mimeType);
  }
});

test("images and video get the on-screen watermark", () => {
  for (const mimeType of [
    "image/png",
    "image/jpeg",
    "image/webp",
    "video/mp4",
  ]) {
    assert.equal(watermarkModeFor(mimeType), "on_screen", mimeType);
  }
});

test("audio and other files get no watermark", () => {
  for (const mimeType of ["audio/mpeg", "text/plain"]) {
    assert.equal(watermarkModeFor(mimeType), "none", mimeType);
  }
});

test("MIME types are read without case, spaces or parameters", () => {
  assert.equal(watermarkModeFor(" Application/PDF "), "burned_in");
  assert.equal(watermarkModeFor("IMAGE/PNG"), "on_screen");
  assert.equal(watermarkModeFor("video/webm; codecs=vp9"), "on_screen");
  assert.equal(
    watermarkModeFor("application/vnd.ms-excel.sheet.macroEnabled.12"),
    "burned_in",
  );
  assert.equal(watermarkModeFor(""), "none");
  assert.equal(watermarkModeFor("application/octet-stream"), "none");
  assert.equal(watermarkModeFor("imagery/png"), "none");
});

test("each stored file type gets the mode its routes and viewers use", () => {
  // Burned in exactly where the file and download routes burn it in today.
  for (const fileType of [
    "pdf",
    "docx",
    "xlsx",
    "xlsm",
    "pptx",
    "csv",
    "md",
    "doc",
    "ppt",
    "xls",
  ]) {
    assert.equal(watermarkModeForFileType(fileType), "burned_in", fileType);
    assert.equal(
      isWatermarkEligibleDocument({ fileType, storagePath: null }),
      true,
      fileType,
    );
  }

  // Every type the image and video viewers show.
  for (const fileType of [
    "jpg",
    "jpeg",
    "png",
    "webp",
    "mp4",
    "webm",
    "mov",
    "avi",
    "mkv",
  ]) {
    assert.equal(watermarkModeForFileType(fileType), "on_screen", fileType);
    assert.equal(
      isWatermarkEligibleDocument({ fileType, storagePath: null }),
      false,
      fileType,
    );
  }

  for (const fileType of ["mp3", "wav", "ogg", "aac", "txt", "zip", ""]) {
    assert.equal(watermarkModeForFileType(fileType), "none", fileType);
  }
  assert.equal(watermarkModeForFileType(" .PNG "), "on_screen");
  assert.equal(watermarkModeForFileType(null), "none");
  assert.equal(watermarkModeForFileType(undefined), "none");
});

test("no file the image or video viewer shows can skip the on-screen mark", () => {
  // The viewers choose a file by extension (fileTypes.ts) and the gate by
  // MIME type, so a type added to one list only would show unmarked.
  const candidates = new Set<string>([
    ...ALL_SUPPORTED_EXTENSIONS,
    ...["gif", "bmp", "svg", "tif", "tiff", "heic", "heif", "avif", "jfif"],
    ...["m4v", "ogv", "3gp", "mpg", "mpeg", "wmv", "flv", "m2ts"],
    ...["flac", "m4a", "opus"],
  ]);
  let media = 0;
  for (const extension of candidates) {
    if (isImageExtension(extension) || isVideoExtension(extension)) {
      media += 1;
      assert.equal(watermarkModeForFileType(extension), "on_screen", extension);
    }
    if (isAudioExtension(extension)) {
      assert.equal(watermarkModeForFileType(extension), "none", extension);
    }
  }
  assert.ok(media >= 9, "every image and video type is checked");
});

test("the on-screen lines are the burned-in lines: text, then email, IP and date", () => {
  const definition: WatermarkDefinition = {
    text: " Acme confidential ",
    color: "#4B5563",
    fontSize: 1.2,
    opacity: 0.65,
  };
  const datetime = new Date("2026-12-13T09:30:00.000Z");
  assert.deepEqual(
    buildWatermarkPayload(definition, {
      email: "viewer@example.com",
      ip: "203.0.113.7",
      datetime,
    }).lines,
    [
      "Acme confidential",
      "viewer@example.com",
      "203.0.113.7",
      "2026-12-13T09:30:00.000Z",
    ],
  );
});

test("the watermark route answers with those lines only after its existing checks", () => {
  // Sprint 3: the serve code is in handler.ts (both access paths), the
  // pre-Sprint 3 gates in legacy.ts, the shared gates in the access decision.
  const source = readSource(WATERMARK_ROUTE);
  const legacy = readSource("src/app/api/public/links/watermark/legacy.ts");
  const shared = readSource(
    "src/modules/public-links/server/accessContentOperations.ts",
  );
  assert.match(
    source,
    /lines:\s*buildWatermarkPayload\(definition,\s*dynamicValues\)\.lines/,
  );

  const answerIndex = source.indexOf("apply: true");
  assert.ok(answerIndex > 0, "the route still has one success answer");
  assert.equal(source.indexOf("apply: true", answerIndex + 1), -1);
  // The gate stage (either path) runs before anything is served.
  const gateIndex = source.indexOf("await gate(");
  assert.ok(gateIndex >= 0 && gateIndex < answerIndex, "gate before answer");
  assert.ok(
    source.indexOf("if (access instanceof Response) return access;") <
      answerIndex,
  );
  const definitionIndex = source.indexOf("if (!definition)");
  assert.ok(definitionIndex > gateIndex && definitionIndex < answerIndex);
  assert.doesNotMatch(legacy, /apply: true/);
  for (const check of [
    "Access confirmation required",
    "Access expired",
    "getPublicLinkAvailabilityError(link)",
    "hasWorkspaceEntitlement(link.workspace_id)",
    "if (!link.apply_watermark)",
    "Document not part of data room",
    "EMAIL_OTP_REQUIRED",
    "EMAIL_NOT_ALLOWED",
    "ALC_NOT_ALLOWED",
  ]) {
    assert.ok(legacy.indexOf(check) >= 0, `legacy: ${check}`);
  }
  const sharedGates = shared.slice(
    shared.indexOf("const watermarkGates"),
    shared.indexOf("export const WATERMARK_GATES"),
  );
  for (const check of [
    "Access confirmation required",
    "Access expired",
    "hasWorkspaceEntitlement(linkOf(ctx).workspace_id)",
    "apply_watermark",
    "Document not part of data room",
    "EMAIL_OTP_REQUIRED",
    "EMAIL_NOT_ALLOWED",
    'documentPermissionsGate("json").run(ctx)',
  ]) {
    assert.ok(sharedGates.indexOf(check) >= 0, `shared: ${check}`);
  }
  // The room-permission gate the watermark route shares refuses with ALC.
  const permissionsGate = shared.slice(
    shared.indexOf("const documentPermissionsGate"),
    shared.indexOf("const ruleUnavailable"),
  );
  assert.match(permissionsGate, /return alcDenied\(\);/);
  assert.match(shared, /const alcDenied = \(\)[^;]*code: "ALC_NOT_ALLOWED"/);

  // The answer never depends on the file type: the link's own gates decide.
  assert.doesNotMatch(source, /file_type|watermarkModeFor/);
  assert.doesNotMatch(legacy, /file_type|watermarkModeFor/);
});

test("link settings say which files get which mark, on document and room links", () => {
  const source = readSource(LINK_SETTINGS_PANEL);
  assert.match(
    source,
    new RegExp(`const WATERMARK_MODES_NOTE =\\s*"${escapeRegExp(O4)}";`),
    "O4 is kept word for word in one string",
  );
  assert.match(source, /const watermarkModesNoteId = useId\(\);/);
  assert.match(
    source,
    /<p\s+id=\{watermarkModesNoteId\}[^>]*>\s*\{WATERMARK_MODES_NOTE\}\s*<\/p>/,
  );
  assert.match(
    source,
    /aria-label="Toggle watermark"\s+aria-describedby=\{watermarkModesNoteId\}/,
  );

  // The note sits next to the switch in the Security tab, which has no
  // link-type condition, so document and room links both show it.
  const securityStart = source.search(/<TabsContent\s+value="security"/);
  const securityEnd = source.search(/<TabsContent\s+value="access"/);
  assert.ok(securityStart > 0 && securityEnd > securityStart);
  const security = source.slice(securityStart, securityEnd);
  assert.ok(security.includes("{WATERMARK_MODES_NOTE}"));
  assert.ok(security.includes('aria-label="Toggle watermark"'));
  assert.doesNotMatch(security, /resourceType/);
});
