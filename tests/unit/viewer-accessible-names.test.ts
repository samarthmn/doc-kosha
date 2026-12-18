import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// WCAG 2.5.3 (axe `label-content-name-mismatch`): a control's accessible name
// must contain its visible text. WCAG 4.1.2 (axe `aria-allowed-attr`,
// `aria-roles`): only valid roles, and only attributes the role allows.

const tagsWith = (markup: string, needle: RegExp): string[] =>
  (markup.match(/<[a-z]+\b[^>]*>/g) ?? []).filter((tag) => needle.test(tag));

test("a decorative separator has no orientation; a semantic one keeps it", async () => {
  const { Separator } = await import("@/components/ui/separator");
  const decorative = renderToStaticMarkup(
    React.createElement(Separator, { orientation: "vertical" }),
  );
  assert.match(decorative, /role="none"/);
  assert.doesNotMatch(decorative, /aria-orientation/);

  const semantic = renderToStaticMarkup(
    React.createElement(Separator, {
      orientation: "vertical",
      decorative: false,
    }),
  );
  assert.match(semantic, /role="separator"/);
  assert.match(semantic, /aria-orientation="vertical"/);
});

test("the PDF zoom button's name contains the zoom it shows", async () => {
  const { default: PdfViewerWithControls } =
    await import("@/components/documents/pdf/PdfViewerWithControls");
  const markup = renderToStaticMarkup(
    React.createElement(PdfViewerWithControls, {
      fileUrl: "/dummy-pdf.pdf",
      theme: "light",
      renderError: () => React.createElement("p", null, "failed"),
    }),
  );
  const [zoomButton] = tagsWith(markup, /aria-label="Zoom level/);
  assert.ok(zoomButton, "the zoom button renders");
  const label = /aria-label="([^"]*)"/.exec(zoomButton)?.[1] ?? "";
  assert.ok(label.startsWith("Zoom level"), label);
  assert.ok(label.includes("100"), `"${label}" names the visible 100 %`);
  for (const tag of tagsWith(markup, /aria-orientation/)) {
    assert.doesNotMatch(tag, /role="none"/, tag);
  }
});

test("the top loading bar is hidden from assistive technology", async () => {
  const { TOP_LOADER_TEMPLATE } =
    await import("@/components/layouts/topLoaderTemplate");
  // nprogress finds the bar by `[role="bar"]`, which is not an ARIA role:
  // the decorative bar must be out of the accessibility tree.
  assert.match(TOP_LOADER_TEMPLATE, /class="bar"[^>]*role="bar"/);
  assert.match(TOP_LOADER_TEMPLATE, /<div class="bar"[^>]*aria-hidden="true"/);
  assert.doesNotMatch(TOP_LOADER_TEMPLATE, /spinner/);
  const layout = await readFile(
    "src/components/layouts/MainLayout.tsx",
    "utf8",
  );
  assert.match(layout, /<NextTopLoader[^>]*template=\{TOP_LOADER_TEMPLATE\}/);
});

test("room rows take their name from the text they show", async () => {
  const source = await readFile(
    "src/components/pages/PublicDataRoomViewerClient.tsx",
    "utf8",
  );
  // A row that shows the name plus its size or file count must not replace
  // that text with "Open <name>". Icon-only and "Open" buttons may.
  const rowLinks = [
    ...source.matchAll(/<Link\b(?:(?!<\/Link>)[\s\S])*?<\/Link>/g),
  ]
    .map((match) => match[0])
    .filter((link) => /fileCountLabel|formatPublicFileSize/.test(link));
  assert.equal(rowLinks.length, 3, "phone folder, phone file, desktop folder");
  for (const link of rowLinks) {
    assert.doesNotMatch(link, /aria-label=/, link.slice(0, 200));
  }
});
