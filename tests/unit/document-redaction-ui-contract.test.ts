import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { describeSuggestionsApply } from "@/components/documents/redaction/RedactionSuggestionsPanel";
import {
  getRedactionReadiness,
  needsRedactionReload,
  readRedactionFailure,
  REDACTION_SOURCE_CHANGED,
} from "@/modules/documents/redactionSource";
import {
  createEngineFailure,
  toPublicEngineErrorResponse,
} from "@/server/engineErrors";

const studioSource = readFileSync(
  path.join(
    process.cwd(),
    "src",
    "components",
    "documents",
    "redaction",
    "DocumentRedactionStudio.tsx",
  ),
  "utf8",
);

test("redaction studio parses the client-safe warning header allowlist", () => {
  assert.match(studioSource, /REDACTION_WARNINGS_HEADER/);
  assert.match(studioSource, /REDACTION_WARNING_CODES/);
  assert.match(
    studioSource,
    /headers\.get\(REDACTION_WARNINGS_HEADER\)[\s\S]*\.split\(","\)[\s\S]*\.trim\(\)/,
  );
});

test("redaction studio holds a result with warnings for explicit confirmation", () => {
  assert.match(studioSource, /generateRedactedPdf/);
  assert.match(studioSource, /commitRedactedPdf/);
  assert.match(
    studioSource,
    /warningCodes\.length > 0[\s\S]*describeRedactionWarnings[\s\S]*setPendingRedactedPdf/,
  );
});

test("redaction warning discard handler is mutation-free", () => {
  const discardStart = studioSource.indexOf(
    "const discardPendingRedactedPdf = useCallback",
  );
  const confirmStart = studioSource.indexOf(
    "const confirmPendingRedactedPdf = useCallback",
  );

  assert.notEqual(discardStart, -1);
  assert.ok(confirmStart > discardStart);

  const discardSource = studioSource.slice(discardStart, confirmStart);
  assert.match(discardSource, /setPendingRedactedPdf\(null\)/);
  assert.match(discardSource, /setIsSaving\(false\)/);
  assert.doesNotMatch(
    discardSource,
    /fetch\(|supabase|commitRedactedPdf|deleteUploadedObject/,
  );
  assert.match(
    studioSource,
    /onOpenChange=\{\(open\) => \{[\s\S]*discardPendingRedactedPdf\(\)/,
  );
});

test("redaction studio reserves a bounded mobile document canvas", () => {
  const canvasClasses =
    studioSource.match(/"([^"]*h-\[68dvh\][^"]*)"/)?.[1].split(/\s+/) ?? [];

  for (const token of [
    "flex",
    "flex-col",
    "h-[68dvh]",
    "min-h-[28rem]",
    "max-h-[44rem]",
    "lg:h-auto",
    "lg:min-h-0",
    "lg:max-h-none",
  ]) {
    assert.ok(canvasClasses.includes(token), `missing ${token}`);
  }
  assert.match(studioSource, /className="h-full min-h-0 w-full flex-1"/);
});

test("redaction studio names the file it opened when it redacts and when it saves", () => {
  assert.match(studioSource, /const \[doc\] = useState\(currentDoc\);/);
  // The redaction, the server finish and the browser's own replace, each
  // whether the result replaces the document or becomes a copy.
  assert.equal(studioSource.match(/expectedStoragePath:/g)?.length, 3);
  assert.equal(
    studioSource.match(/expectedStoragePath: doc\.storage_path,/g)?.length,
    3,
  );
  // The browser's own insert of a copy.
  assert.match(
    studioSource,
    /\.eq\("storage_path", doc\.storage_path\)[\s\S]*REDACTION_SOURCE_CHANGED[\s\S]*\.insert\(\{/,
  );
  assert.match(
    studioSource,
    /expectedConvertedStoragePath: doc\.converted_storage_path/,
  );
});

test("after a replacement the studio refreshes the route data as it leaves", () => {
  // Going back then opens the studio with the document's new file.
  assert.match(
    studioSource,
    /result\.mode === "replace"\) \{[^}]*startTransition\(\(\) => \{\s*router\.push\(documentViewHref\);[^}]*router\.refresh\(\);\s*\}\);/,
  );
});

test("a failed redaction shows the engine's or the app's own reason", async () => {
  const fallback = "Failed to process redaction";
  for (const [code, reason] of [
    ["password_protected", /Password-protected/],
    ["deadline_exceeded", /timed out/],
    ["resource_limit", /exceeds processing limits/],
    ["unsupported_feature", /can't be redacted safely/],
  ] as const) {
    const { body, status } = toPublicEngineErrorResponse(
      createEngineFailure({
        code,
        message: "internal",
        operation: "redaction",
      }),
    );
    const failure = await readRedactionFailure(
      Response.json(body, { status }),
      fallback,
    );
    assert.match(failure.message, reason);
    assert.equal(needsRedactionReload(failure.code), false);
  }

  const { status, ...body } = REDACTION_SOURCE_CHANGED;
  const changed = await readRedactionFailure(
    Response.json(body, { status }),
    fallback,
  );
  assert.equal(changed.message, body.error);
  assert.equal(needsRedactionReload(changed.code), true);

  assert.deepEqual(
    await readRedactionFailure(
      new Response("<html>", { status: 502 }),
      fallback,
    ),
    { message: fallback, code: null },
  );
});

test("a failed preview is named as failed, with its reason", () => {
  const document = {
    file_type: "docx",
    converted_storage_path: null,
    conversion_status: "failed",
    conversion_fallback_reason: "password_protected",
  };
  const failed = getRedactionReadiness(document);
  assert.ok(!failed.ready);
  assert.match(failed.reason, /preview of this file failed/);
  assert.match(failed.previewFailure?.reason ?? "", /password-protected/);

  const processing = getRedactionReadiness({
    ...document,
    conversion_status: "in_progress",
    conversion_fallback_reason: null,
  });
  assert.ok(!processing.ready);
  assert.match(processing.reason, /still processing/);
  assert.equal(processing.previewFailure, null);

  assert.equal(
    getRedactionReadiness({
      ...document,
      conversion_status: "completed",
      converted_storage_path: "converted.pdf",
    }).ready,
    true,
  );
  assert.equal(
    getRedactionReadiness({ ...document, file_type: "pdf" }).ready,
    true,
  );
});

test("the question before applying suggestions says what happens to the old file", () => {
  assert.match(describeSuggestionsApply(true), /stays in version history/);
  const free = describeSuggestionsApply(false);
  assert.doesNotMatch(free, /stays in version history/);
  assert.match(free, /previous file is deleted/);
});
