import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import AudioViewer from "@/components/documents/renderers/AudioViewer";
import UnsupportedWithDownload from "@/components/documents/renderers/UnsupportedWithDownload";
import {
  isFinalPreviewFailure,
  previewFallbackFor,
  type PreviewFallback,
} from "@/lib/previewFailure";
import { PublicMessagesProvider } from "@/modules/public-links/PublicMessagesContext";
import { getPublicMessages } from "@/modules/public-links/i18n";
import {
  PUBLIC_LANGUAGE_VALUES,
  type PublicLanguage,
} from "@/modules/public-links/types";

// DK-17 decision 22: a public viewer who can't see a file is told so and
// asked to contact the sender. Only a link that allows downloads and needs no
// watermark offers the original.

const SRC = "/api/public/links/file?linkId=l&documentId=d&variant=original";

/** How each language says "download"; V1 must use none of them. */
const DOWNLOAD_WORDS: Record<PublicLanguage, RegExp> = {
  en: /download/i,
  fr: /t[ée]l[ée]charg/i,
  es: /descarg/i,
  de: /herunterlad|download/i,
};

const decodeHtml = (html: string): string =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const textOf = (html: string): string =>
  decodeHtml(html.replace(/<[^>]*>/g, " "));

const inLanguage = (
  language: PublicLanguage,
  element: React.ReactElement,
): string =>
  renderToStaticMarkup(
    React.createElement(PublicMessagesProvider, {
      language,
      children: element,
    }),
  );

const readSource = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("only a link that allows downloads and needs no watermark offers the download", () => {
  const rows: ReadonlyArray<{
    downloadAllowed: boolean;
    watermarkRequired: boolean;
    expected: PreviewFallback;
  }> = [
    {
      downloadAllowed: false,
      watermarkRequired: false,
      expected: "contact_sender",
    },
    {
      downloadAllowed: false,
      watermarkRequired: true,
      expected: "contact_sender",
    },
    {
      downloadAllowed: true,
      watermarkRequired: true,
      expected: "contact_sender",
    },
    {
      downloadAllowed: true,
      watermarkRequired: false,
      expected: "offer_download",
    },
  ];
  for (const { downloadAllowed, watermarkRequired, expected } of rows) {
    assert.equal(
      previewFallbackFor({ downloadAllowed, watermarkRequired }),
      expected,
      `downloadAllowed=${downloadAllowed} watermarkRequired=${watermarkRequired}`,
    );
  }
});

test("a setting that is not a plain true or false never offers the download", () => {
  const unclear = [undefined, null, "true", "false", 1, 0] as unknown[];
  for (const value of unclear) {
    assert.equal(
      previewFallbackFor({
        downloadAllowed: value as boolean,
        watermarkRequired: false,
      }),
      "contact_sender",
      `downloadAllowed=${String(value)}`,
    );
    assert.equal(
      previewFallbackFor({
        downloadAllowed: true,
        watermarkRequired: value as boolean,
      }),
      "contact_sender",
      `watermarkRequired=${String(value)}`,
    );
  }
});

test("V1 neither mentions nor offers a download, in every language", () => {
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const messages = getPublicMessages(language);
    const html = inLanguage(
      language,
      React.createElement(UnsupportedWithDownload, {
        src: SRC,
        message: "Owner text that must not show",
        allowDownload: true,
        previewFallback: "contact_sender",
      }),
    );
    const text = textOf(html);
    assert.ok(text.includes(messages.messages.previewFailed), language);
    assert.ok(!text.includes("Owner text"), language);
    assert.doesNotMatch(html, /<a\b/, language);
    assert.doesNotMatch(html, /\sdownload(=|\s|>)/, language);
    assert.doesNotMatch(html, /links\/file/, language);
    assert.doesNotMatch(text, DOWNLOAD_WORDS[language], language);
    assert.match(html, /role="alert"/, language);
    assert.match(html, /data-dk-preview-fallback="contact_sender"/, language);
  }
});

test("V2 offers the original with the Download file button, in every language", () => {
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const messages = getPublicMessages(language);
    // Attribute values keep `>` escaped, so the tag is matched before decoding.
    const raw = inLanguage(
      language,
      React.createElement(UnsupportedWithDownload, {
        src: SRC,
        message: "Owner text that must not show",
        allowDownload: true,
        previewFallback: "offer_download",
      }),
    );
    const html = decodeHtml(raw);
    assert.ok(html.includes(messages.messages.previewFailedCanDownload));
    assert.ok(!html.includes("Owner text"), language);
    const anchor = raw.match(/<a\b[^>]*>([^<]*)<\/a>/);
    assert.ok(anchor, language);
    assert.match(anchor[0], /\sdownload=""/, language);
    assert.ok(decodeHtml(anchor[0]).includes(`href="${SRC}"`), language);
    assert.equal(
      decodeHtml(anchor[1]),
      messages.messages.downloadFile,
      language,
    );
    assert.match(html, /data-dk-preview-fallback="offer_download"/, language);
  }
});

test("a download offer the link does not allow falls back to V1", () => {
  const html = inLanguage(
    "en",
    React.createElement(UnsupportedWithDownload, {
      src: SRC,
      message: "Owner text",
      allowDownload: false,
      previewFallback: "offer_download",
    }),
  );
  assert.ok(
    textOf(html).includes(getPublicMessages("en").messages.previewFailed),
  );
  assert.doesNotMatch(html, /<a\b/);
});

test("the owner's fallback keeps its own text and download setting", () => {
  const withDownload = renderToStaticMarkup(
    React.createElement(UnsupportedWithDownload, {
      src: SRC,
      message: "Preview isn't available yet.",
    }),
  );
  assert.ok(decodeHtml(withDownload).includes("Preview isn't available yet."));
  assert.match(withDownload, /<a\b[^>]*download=""[^>]*>Download file<\/a>/);
  assert.doesNotMatch(withDownload, /data-dk-preview-fallback/);

  const withoutDownload = renderToStaticMarkup(
    React.createElement(UnsupportedWithDownload, {
      src: SRC,
      message: "Preview isn't available yet.",
      allowDownload: false,
    }),
  );
  assert.doesNotMatch(withoutDownload, /<a\b/);
});

/** Renders the audio player as if the browser could (or could not) play it. */
const renderAudio = (
  canPlay: boolean,
  props: Partial<React.ComponentProps<typeof AudioViewer>>,
  language: PublicLanguage = "en",
): string => {
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.document;
  globals.document = {
    createElement: () => ({ canPlayType: () => (canPlay ? "maybe" : "") }),
  };
  try {
    return inLanguage(
      language,
      React.createElement(AudioViewer, {
        src: SRC,
        ext: "mp3",
        fileName: "memo.mp3",
        ...props,
      }),
    );
  } finally {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  }
};

test("the audio fallback obeys the download setting", () => {
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const messages = getPublicMessages(language);
    const noDownload = renderAudio(
      false,
      { allowDownload: true, previewFallback: "contact_sender" },
      language,
    );
    assert.ok(
      textOf(noDownload).includes(messages.messages.previewFailed),
      language,
    );
    assert.doesNotMatch(noDownload, /<a\b|<audio\b/, language);
    assert.doesNotMatch(textOf(noDownload), DOWNLOAD_WORDS[language]);

    const download = decodeHtml(
      renderAudio(
        false,
        { allowDownload: true, previewFallback: "offer_download" },
        language,
      ),
    );
    assert.ok(download.includes(messages.messages.previewFailedCanDownload));
    assert.match(download, /<a\b[^>]*download=""/, language);
  }

  // The owner's player keeps its message, and a version preview that allows
  // no download gets no link.
  const owner = renderAudio(false, {});
  assert.match(decodeHtml(owner), /cannot play \.mp3 audio/);
  assert.match(owner, /<a\b[^>]*download=""/);
  assert.doesNotMatch(renderAudio(false, { allowDownload: false }), /<a\b/);
});

test("a playable audio file renders the player, not the fallback", () => {
  const html = renderAudio(true, { previewFallback: "contact_sender" });
  assert.match(html, /<audio\b/);
  assert.ok(
    !textOf(html).includes(getPublicMessages("en").messages.previewFailed),
  );
});

test("a file that can't be read or processed is final; sessions, busy engines and retries are not", () => {
  const final = [
    { name: "InvalidPDFException" },
    { name: "InvalidPDFException", status: 200 },
    { status: 400, retryable: false },
    { status: 413, retryable: false },
    { status: 415, code: "unsupported_format", retryable: false },
    { status: 422, code: "malformed_container", retryable: false },
    { status: 502, code: "internal_error", retryable: false },
    { status: 503, code: "CONVERSION_FAILED", retryable: false },
  ];
  for (const failure of final) {
    assert.equal(isFinalPreviewFailure(failure), true, JSON.stringify(failure));
  }

  const retryable = [
    {},
    { name: "UnknownErrorException" },
    { status: 401, retryable: false },
    { status: 403, code: "BANDWIDTH_LIMIT_REACHED", retryable: false },
    { status: 404, retryable: false },
    { status: 409, code: "DOCUMENT_PROCESSING", retryable: false },
    { status: 429, code: "queue_busy", retryable: true },
    { status: 502, code: "trap", retryable: true },
    { status: 503, code: "FILE_STORAGE_UNAVAILABLE", retryable: true },
    { status: 500, retryable: false },
    { status: 200, retryable: false },
  ];
  for (const failure of retryable) {
    assert.equal(
      isFinalPreviewFailure(failure),
      false,
      JSON.stringify(failure),
    );
  }
});

test("every public fallback in the renderer gets the link's preview fallback", () => {
  const renderer = readSource("src/components/documents/DocumentRenderer.tsx");
  const fallbacks = renderer.match(/<UnsupportedWithDownload\b[\s\S]*?\/>/g);
  assert.ok(fallbacks && fallbacks.length >= 3);
  for (const fallback of fallbacks) {
    assert.match(fallback, /previewFallback=\{previewFallback\}/);
  }
  const audio = renderer.match(/<AudioViewer\b[\s\S]*?\/>/)?.[0] ?? "";
  assert.match(audio, /allowDownload=\{allowDownload\}/);
  assert.match(audio, /previewFallback=\{previewFallback\}/);
  const video = renderer.match(/<VideoViewer\b[\s\S]*?\/>/)?.[0] ?? "";
  assert.match(video, /previewFallback=\{previewFallback\}/);

  const videoViewer = readSource(
    "src/components/documents/renderers/VideoViewer.tsx",
  );
  const videoFallbacks = videoViewer.match(
    /<UnsupportedWithDownload\b[\s\S]*?\/>/g,
  );
  assert.ok(videoFallbacks && videoFallbacks.length >= 2);
  for (const fallback of videoFallbacks) {
    assert.match(fallback, /previewFallback=\{previewFallback\}/);
  }

  const viewer = readSource("src/components/documents/Viewer.tsx");
  assert.match(
    viewer,
    /accessMode === "public"\s*\?\s*previewFallbackFor\(\{\s*downloadAllowed: allowDownload,\s*watermarkRequired,?\s*\}\)\s*:\s*null/,
  );
  assert.match(
    viewer,
    /<DocumentRenderer[\s\S]*?previewFallback=\{publicPreviewFallback\}[\s\S]*?\/>/,
  );
  // The old public dead ends are gone from the public paths.
  assert.doesNotMatch(viewer, /viewerMessages\.securePreviewUnavailable/);
});
