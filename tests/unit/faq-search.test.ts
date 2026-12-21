import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

test("createFaqItemIds keeps the 16 public question ids", () => {
  assert.deepEqual(createFaqItemIds(items.map((item) => item.q)), [
    "what-is-dockosha",
    "whats-the-difference-between-a-secure-link-and-a-data-room",
    "can-i-create-multiple-links-for-the-same-document",
    "do-you-charge-per-viewer-or-per-share-link",
    "do-you-offer-a-trial",
    "is-dockosha-open-source",
    "can-i-self-host-dockosha-today",
    "does-open-source-mean-every-cloud-feature-is-free",
    "which-file-types-can-i-upload",
    "what-happens-when-i-upload-a-pptx-docx-xlsx-or-xlsm-file",
    "what-powers-document-processing-in-dockosha",
    "how-do-watermarked-downloads-work",
    "how-can-i-restrict-access-to-a-shared-document",
    "does-analytics-collect-personal-data",
    "can-i-export-analytics-to-csv",
    "what-can-i-track-with-analytics",
  ]);
});

test("FAQ questions, answers and section titles are not reworded", () => {
  const hash = createHash("sha256")
    .update(JSON.stringify(faqCopy.sections))
    .digest("hex");
  assert.equal(
    hash,
    // Round 5 (DK-70, owner decision 5): "one public application source
    // edition" became "one open-source edition of DocKosha". Round 8: the
    // owner's sentence "DocKosha has one open-source edition." replaced it.
    "656e3315ad00d2c2c47a4a6742783e59d317709af89eeaffdd6bc2c3ca46643d",
  );
});

test("FAQ says the owner's open-source sentence, not the earlier phrases (round 8)", () => {
  const text = JSON.stringify(faqCopy.sections);
  assert.ok(text.includes("DocKosha has one open-source edition."));
  assert.ok(!text.includes("one open-source edition of DocKosha"));
  assert.ok(!text.includes("public application source edition"));
});

test("FAQ meta description keeps the original subtitle wording", () => {
  assert.equal(
    (faqCopy as { metaDescription?: string }).metaDescription,
    "Quick answers about secure document sharing, virtual data rooms, analytics, and privacy.",
  );
});
