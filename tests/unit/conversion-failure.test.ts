import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  PROVIDER_ERROR_CODES,
  type ProviderErrorCode,
} from "@dockosha/provider-interface";
import {
  ConversionFailureNotice,
  PreviewFailedMark,
} from "@/components/documents/ConversionFailureNotice";
import {
  describeConversionFailure,
  describeFailedPreview,
  type ConversionFailureDescription,
} from "@/lib/conversionFailure";

// DK-17 (Q23, Q24): the owner sees a plain reason and a next step for every
// engine error code, worded by the spec's table, and never the raw code.

const ENGINE_PROBLEM: ConversionFailureDescription = {
  reason: "The preview engine had a problem.",
  nextStep: "Try again later. If it keeps failing, upload a PDF.",
};

// Sprint 3 (task 10): a transient code is retried automatically, so a
// document shows it only after the retries ran out, and its reason says so.
const ENGINE_PROBLEM_RETRIED: ConversionFailureDescription = {
  reason: "The preview engine had a problem. Automatic retries have ended.",
  nextStep: ENGINE_PROBLEM.nextStep,
};

const FREE_OFFICE: ConversionFailureDescription = {
  reason: "Free workspaces can't convert Office files.",
  nextStep: "Upload a PDF, or move to a paid plan to convert Office files.",
};

const TABLE: Record<ProviderErrorCode, ConversionFailureDescription> = {
  invalid_input: {
    reason: "The file looks damaged, or isn't the type its name says.",
    nextStep:
      "Open it on your computer, save it again and upload the new copy.",
  },
  unsupported_format: {
    reason: "DocKosha can't preview this file type.",
    nextStep: "Upload it as a PDF.",
  },
  unsupported_feature: {
    reason: "The file uses something DocKosha can't draw yet.",
    nextStep: "Save it as a PDF and upload that.",
  },
  missing_glyph: {
    reason: "The file uses characters no available font can show.",
    nextStep: "Embed the fonts when you save it, or upload a PDF.",
  },
  missing_asset: {
    reason: "Part of the file, such as a picture, is missing.",
    nextStep: "Save it again with everything included, or upload a PDF.",
  },
  password_protected: {
    reason: "The file is password-protected.",
    nextStep: "Remove the password and upload it again.",
  },
  malformed_container: {
    reason: "The file is damaged.",
    nextStep:
      "Save it again from the app that made it and upload the new copy.",
  },
  resource_limit: {
    reason: "The file is too large or complex to preview.",
    nextStep: "Make it smaller or split it, then upload it again.",
  },
  invalid_output: {
    reason: "The preview came out wrong, so it isn't shown.",
    nextStep: "Try again. If it fails again, upload a PDF.",
  },
  internal_error: ENGINE_PROBLEM,
  deadline_exceeded: {
    reason: "The preview took too long. Automatic retries have ended.",
    nextStep: "Try again. A very large file may need splitting.",
  },
  queue_busy: {
    reason: "The preview service was busy. Automatic retries have ended.",
    nextStep: "Try again in a few minutes.",
  },
  worker_boot_failed: ENGINE_PROBLEM_RETRIED,
  engine_unavailable: ENGINE_PROBLEM_RETRIED,
  trap: ENGINE_PROBLEM_RETRIED,
  protocol_error: ENGINE_PROBLEM,
};

const OFFICE_EXTENSIONS = ["docx", "pptx", "xlsx"] as const;

const decodeHtml = (html: string): string =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const together = (description: ConversionFailureDescription): string =>
  `${description.reason} ${description.nextStep}`;

test("the table covers exactly the engine's error codes", () => {
  assert.deepEqual(Object.keys(TABLE).sort(), [...PROVIDER_ERROR_CODES].sort());
});

test("every engine code gives the table's reason and next step, never the raw code", () => {
  for (const code of PROVIDER_ERROR_CODES) {
    for (const fileExtension of ["docx", "pptx", "xlsx", "csv", "md", "pdf"]) {
      for (const workspaceIsFree of [false, true]) {
        if (
          workspaceIsFree &&
          code === "unsupported_feature" &&
          fileExtension !== "pdf"
        ) {
          continue; // The Free rule's own row, checked below.
        }
        const described = describeConversionFailure({
          code,
          fileExtension,
          workspaceIsFree,
        });
        const context = `${code} ${fileExtension} free=${workspaceIsFree}`;
        assert.deepEqual(described, TABLE[code], context);
        assert.ok(!together(described).includes(code), context);
        assert.doesNotMatch(together(described), /\b[a-z]+_[a-z_]+\b/, context);
      }
    }
  }
});

test("an unknown or missing code reads as an engine problem", () => {
  const unknown = [
    null,
    "",
    " ",
    "gotenberg_timeout",
    "INVALID_INPUT",
    " invalid_input",
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
  ];
  for (const code of unknown) {
    assert.deepEqual(
      describeConversionFailure({
        code,
        fileExtension: "docx",
        workspaceIsFree: false,
      }),
      ENGINE_PROBLEM,
      JSON.stringify(code),
    );
  }
});

test("a Free workspace's Office file names the PDF way out and the paid plan", () => {
  for (const fileExtension of [
    ...OFFICE_EXTENSIONS,
    "DOCX",
    ".pptx",
    " xlsx ",
  ]) {
    const described = describeConversionFailure({
      code: "unsupported_feature",
      fileExtension,
      workspaceIsFree: true,
    });
    assert.deepEqual(described, FREE_OFFICE, fileExtension);
    assert.match(together(described), /PDF/, fileExtension);
    assert.match(together(described), /paid plan/, fileExtension);
  }
  // The Free rule that stops Office conversion stops these too, so they get
  // the same reason.
  for (const fileExtension of ["xlsm", "csv", "md"]) {
    assert.deepEqual(
      describeConversionFailure({
        code: "unsupported_feature",
        fileExtension,
        workspaceIsFree: true,
      }),
      FREE_OFFICE,
      fileExtension,
    );
  }
});

test("a Free workspace's PDF mentions no plan", () => {
  for (const code of PROVIDER_ERROR_CODES) {
    const described = describeConversionFailure({
      code,
      fileExtension: "pdf",
      workspaceIsFree: true,
    });
    assert.deepEqual(described, TABLE[code], code);
    assert.doesNotMatch(together(described), /plan/i, code);
  }
});

test("the plan is named only for the Free rule's own failure", () => {
  for (const fileExtension of OFFICE_EXTENSIONS) {
    assert.deepEqual(
      describeConversionFailure({
        code: "unsupported_feature",
        fileExtension,
        workspaceIsFree: false,
      }),
      TABLE.unsupported_feature,
      fileExtension,
    );
    for (const code of PROVIDER_ERROR_CODES) {
      if (code === "unsupported_feature") continue;
      const described = describeConversionFailure({
        code,
        fileExtension,
        workspaceIsFree: true,
      });
      assert.doesNotMatch(
        together(described),
        /plan/i,
        `${code} ${fileExtension}`,
      );
    }
  }
  // Images, audio and video are never converted, so the Free rule is not why.
  assert.deepEqual(
    describeConversionFailure({
      code: "unsupported_feature",
      fileExtension: "png",
      workspaceIsFree: true,
    }),
    TABLE.unsupported_feature,
  );
});

test("only a failed preview gets a reason", () => {
  for (const conversionStatus of [
    "completed",
    "pending",
    "in_progress",
    null,
    undefined,
  ]) {
    assert.equal(
      describeFailedPreview({
        conversionStatus,
        code: "malformed_container",
        fileExtension: "docx",
        workspaceIsFree: false,
      }),
      null,
      String(conversionStatus),
    );
  }
  assert.deepEqual(
    describeFailedPreview({
      conversionStatus: "failed",
      code: "malformed_container",
      fileExtension: "docx",
      workspaceIsFree: false,
    }),
    TABLE.malformed_container,
  );
  assert.deepEqual(
    describeFailedPreview({
      conversionStatus: "failed",
      code: null,
      fileExtension: null,
      workspaceIsFree: false,
    }),
    ENGINE_PROBLEM,
  );
});

test("O7 in the file list: the mark as text, then the reason and next step, never the code", () => {
  const failure = TABLE.malformed_container;
  const html = decodeHtml(
    renderToStaticMarkup(
      React.createElement(PreviewFailedMark, { id: "o7-row", failure }),
    ),
  );
  assert.match(html, /id="o7-row"/);
  const mark = html.indexOf("Preview failed");
  assert.ok(mark >= 0);
  assert.ok(html.indexOf(failure.reason) > mark);
  assert.ok(html.indexOf(failure.nextStep) > html.indexOf(failure.reason));
  assert.doesNotMatch(html, /malformed_container/);
  // The icon is decoration; the words carry the meaning.
  assert.doesNotMatch(html, /<svg(?![^>]*aria-hidden="true")[^>]*>/);
});

test("O7 in the owner's viewer: Preview failed, the reason and the next step", () => {
  const failure = FREE_OFFICE;
  const html = decodeHtml(
    renderToStaticMarkup(
      React.createElement(ConversionFailureNotice, { failure }),
    ),
  );
  assert.match(html, /role="status"/);
  const mark = html.indexOf("Preview failed");
  assert.ok(mark >= 0);
  assert.ok(html.indexOf(failure.reason) > mark);
  assert.ok(html.indexOf(failure.nextStep) > html.indexOf(failure.reason));
  assert.doesNotMatch(html, /unsupported_feature/);
  assert.doesNotMatch(html, /<svg(?![^>]*aria-hidden="true")[^>]*>/);
});
