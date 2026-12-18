import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CommentThreadCard } from "@/modules/comments/components/CommentThreadCard";
import { generateNdaTemplate } from "@/modules/nda/template";

// Review round 1 of the Sprint 2 fixes: two German texts are too long for a
// phone. They must wrap instead of overflowing or squeezing other text.

test("the agreement title may break a long word, so the German title fits a phone", () => {
  const { previewHtml } = generateNdaTemplate({
    workspaceName: "Acme",
    documentTitle: "Proposal.pdf",
    effectiveDate: "2026-12-13T12:00:00.000Z",
    bodyHtmlOverride: "<p>x</p>",
    language: "de",
  });
  const h1Rules = [...previewHtml.matchAll(/\.nda-document h1 \{([^}]*)\}/g)]
    .map((match) => match[1])
    .join("");
  assert.match(h1Rules, /overflow-wrap: anywhere;/);
  assert.match(h1Rules, /hyphens: auto;/);
  assert.ok(previewHtml.includes("<h1>Vertraulichkeitsvereinbarung</h1>"));
});

test("English agreement styles are exactly as before: no title wrapping or hyphens", () => {
  for (const language of [undefined, "en"] as const) {
    const { previewHtml, fullHtml } = generateNdaTemplate({
      workspaceName: "Acme",
      documentTitle: "Proposal.pdf",
      effectiveDate: "2026-12-13T12:00:00.000Z",
      bodyHtmlOverride: "<p>x</p>",
      language,
    });
    for (const html of [previewHtml, fullHtml]) {
      assert.doesNotMatch(html, /overflow-wrap|hyphens/);
      assert.equal(html.match(/\.nda-document h1 \{/g)?.length, 1);
    }
  }
});

test("the comment header wraps, so 'Als gelöst markieren' never squeezes the author's name", () => {
  const markup = renderToStaticMarkup(
    React.createElement(CommentThreadCard, {
      mode: "thread",
      quote: null,
      title: "viewer.with.a.long.name@example.com",
      avatarInitial: "v",
      onClose: () => undefined,
      state: "open",
      canToggleResolve: true,
      onToggleResolve: () => undefined,
      messages: [],
      body: "",
      onBodyChange: () => undefined,
      placeholder: "",
      onSubmit: () => undefined,
      submitLabel: "Senden",
      maxChars: 1000,
      minChars: 1,
      language: "de",
      labels: {
        resolve: "Als gelöst markieren",
        reopen: "Wieder öffnen",
        closeComments: "Kommentare schließen",
        resolved: "Gelöst",
        viewThread: "Thread ansehen",
        deleteComment: "Kommentar löschen",
        deleted: "Gelöscht",
        resolvedDescription: "Dieser Thread ist gelöst.",
        hideThread: "Thread ausblenden",
      },
    }),
  );
  const header =
    /<div class="([^"]*border-b border-border\/60 p-4[^"]*)">/.exec(
      markup,
    )?.[1];
  assert.ok(header, "comment header found");
  assert.match(header, /\bflex-wrap\b/);
  const author = /<div class="(min-w-0[^"]*space-y-3)">/.exec(markup)?.[1];
  assert.ok(author, "author block found");
  assert.match(author, /\bflex-1\b/);
  assert.match(author, /\bbasis-40\b/);
  assert.ok(markup.includes("Als gelöst markieren"));
  assert.ok(markup.includes("viewer.with.a.long.name@example.com"));
});
