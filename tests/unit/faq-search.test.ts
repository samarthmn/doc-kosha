import assert from "node:assert/strict";
import test from "node:test";
import faqCopy from "@/content/faq.json";
import {
  FAQ_SEARCH_MAX_LENGTH,
  createFaqItemIds,
  faqItemMatches,
  parseFaqQuery,
} from "@/modules/faq/faqSearch";

const items = faqCopy.sections.flatMap((section) => section.items);

const countMatches = (raw: string): number => {
  const words = parseFaqQuery(raw);
  return items.filter((item) => faqItemMatches(item, words)).length;
};

test("parseFaqQuery normalizes, splits and cuts the typed text", () => {
  assert.equal(FAQ_SEARCH_MAX_LENGTH, 100);
  assert.deepEqual(parseFaqQuery("  "), []);
  assert.deepEqual(parseFaqQuery(""), []);
  assert.deepEqual(parseFaqQuery("DATA   room"), ["data", "room"]);
  assert.deepEqual(parseFaqQuery("What’s"), ["what's"]);
  assert.equal(parseFaqQuery("x".repeat(300))[0].length, 100);
});

test("faqItemMatches counts the expected questions in the real FAQ", () => {
  assert.equal(items.length, 16);
  assert.equal(countMatches("self-host"), 1);
  assert.equal(countMatches("what's"), 1);
  assert.equal(countMatches("zzzz"), 0);
  assert.equal(countMatches("trial"), 1);
  assert.equal(countMatches("watermark"), 4);
  assert.equal(countMatches("data room"), 3);
  assert.equal(countMatches("room data"), 3);
  assert.equal(countMatches("csv export"), 1);
  assert.equal(countMatches(""), 16);
});

test("odd search text is matched as plain text and never throws", () => {
  assert.equal(countMatches(".*"), 0);
  assert.equal(countMatches("("), 3);
  assert.equal(countMatches("<b>x</b>"), 0);
  assert.equal(countMatches("[a-z"), 0);
});

test("createFaqItemIds builds stable, unique link ids", () => {
  const ids = createFaqItemIds(items.map((item) => item.q));
  assert.equal(ids.length, 16);
  assert.equal(new Set(ids).size, 16);
  assert.ok(ids.includes("can-i-self-host-dockosha-today"));
  assert.deepEqual(createFaqItemIds(["Same?", "Same?", "2FA?", "?"]), [
    "same",
    "same-2",
    "q-2fa",
    "q",
  ]);
});
