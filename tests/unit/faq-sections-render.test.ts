import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import FaqSections from "@/components/marketing/FaqSections";
import faqCopy from "@/content/faq.json";

const count = (html: string, pattern: RegExp): number =>
  (html.match(pattern) ?? []).length;

test("FaqSections with only sections renders the plain pricing markup", () => {
  const html = renderToStaticMarkup(
    React.createElement(FaqSections, { sections: faqCopy.sections }),
  );
  assert.equal(count(html, /<details/g), 16);
  assert.equal(count(html, / id=/g), 0);
  assert.equal(count(html, / hidden/g), 0);
  assert.equal(count(html, /<button/g), 0);
});

test("FaqSections hides sections whose items are all hidden", () => {
  let n = 0;
  const sections = faqCopy.sections.map((section) => ({
    title: section.title,
    items: section.items.map((item) => ({ ...item, id: `item-${++n}` })),
  }));
  const hiddenItemIds = new Set(sections[0].items.map((item) => item.id));
  const html = renderToStaticMarkup(
    React.createElement(FaqSections, { sections, hiddenItemIds }),
  );
  const sectionTags = html.match(/<section[^>]*>/g) ?? [];
  assert.equal(sectionTags.length, 4);
  assert.match(sectionTags[0], / hidden/);
  for (const tag of sectionTags.slice(1)) assert.doesNotMatch(tag, / hidden/);
  const detailsTags = html.match(/<details[^>]*>/g) ?? [];
  assert.equal(detailsTags.length, 16);
  for (let i = 1; i <= 16; i++) {
    assert.ok(detailsTags.some((tag) => tag.includes(` id="item-${i}"`)));
  }
  assert.equal(count(html, /<details[^>]* hidden/g), sections[0].items.length);
});
