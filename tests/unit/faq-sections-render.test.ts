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

const withIds = () => {
  let n = 0;
  return faqCopy.sections.map((section) => ({
    title: section.title,
    items: section.items.map((item) => ({ ...item, id: `item-${++n}` })),
  }));
};

test("renderItemAction renders one action per row, outside every summary", () => {
  const html = renderToStaticMarkup(
    React.createElement(FaqSections, {
      sections: withIds(),
      renderItemAction: (item: { id: string }) =>
        React.createElement("button", {
          type: "button",
          "data-action": item.id,
        }),
    }),
  );
  assert.equal(count(html, /data-action=/g), 16);
  assert.equal(count(html, /<details/g), 16);
  const summaries = html.match(/<summary[\s\S]*?<\/summary>/g) ?? [];
  assert.equal(summaries.length, 16);
  for (const summary of summaries) assert.doesNotMatch(summary, /data-action/);
  const details = html.match(/<details[\s\S]*?<\/details>/g) ?? [];
  for (const block of details) assert.doesNotMatch(block, /data-action/);
});

test("a hidden row hides its action too", () => {
  const sections = withIds();
  const html = renderToStaticMarkup(
    React.createElement(FaqSections, {
      sections,
      hiddenItemIds: new Set(["item-1"]),
      renderItemAction: (item: { id: string }) =>
        React.createElement("button", {
          type: "button",
          "data-action": item.id,
        }),
    }),
  );
  assert.match(html, /<div[^>]* hidden[^>]*><details[^>]*id="item-1"/);
});

test("a section with some hidden items stays visible and ids get scroll-mt-24", () => {
  const sections = withIds();
  const html = renderToStaticMarkup(
    React.createElement(FaqSections, {
      sections,
      hiddenItemIds: new Set([sections[0].items[0].id]),
    }),
  );
  const sectionTags = html.match(/<section[^>]*>/g) ?? [];
  for (const tag of sectionTags) assert.doesNotMatch(tag, / hidden/);
  const detailsTags = html.match(/<details[^>]*>/g) ?? [];
  assert.equal(detailsTags.length, 16);
  for (const tag of detailsTags) assert.match(tag, /scroll-mt-24/);
});
