import assert from "node:assert/strict";
import test from "node:test";

import {
  hasRightToLeftLetters,
  putInReadingOrder,
  type AskPlaces,
} from "../../src/modules/documents/server/readingOrder";

// Arabic and Hebrew come out of a PDF in the order in which they are drawn:
// the letters of a word from its last to its first, and the words from left to
// right or in any other order. The engine is a stand-in that knows where each
// drawn word stands.

const WIDTH = 600;
const HEIGHT = 800;
const FONT = 10;

type Word = {
  /** As the file has it, in drawing order. */
  drawn: string;
  left: number;
  line?: number;
  /** Signs on the page, when fewer than letters. */
  signs?: number;
};

const turned = (word: string) => Array.from(word).reverse().join("");

/** A page of words; `drawnAs` is the text the engine gives for it. */
const read = async (words: Word[], drawnAs: string, places = true) => {
  const boxOf = ({ drawn, left, line = 0 }: Word) => {
    const top = 100 + line * 20;
    const width = drawn.length * 5;
    const percent = {
      left: (left / WIDTH) * 100,
      width: (width / WIDTH) * 100,
    };
    return {
      area: { ...percent, top: (top / HEIGHT) * 100, height: 1.25 },
      redactArea: {
        ...percent,
        // From 0.1 to 0.45 font sizes above the line the letters stand on.
        top: ((top + FONT - 0.45 * FONT) / HEIGHT) * 100,
        height: ((0.35 * FONT) / HEIGHT) * 100,
      },
    };
  };
  const ask: AskPlaces = async ({ phrases, regions }) => ({
    kind: "ok",
    phrases: (phrases ?? []).map(({ pageIndex, text }, index) => ({
      index,
      pageIndex,
      reason: null,
      places: places
        ? words
            .filter(({ drawn }) => drawn === text)
            .map((word) => ({ lines: [boxOf(word)] }))
        : [],
    })),
    regions: (regions ?? []).flatMap((region, index) => {
      const word = words.find(
        (candidate) =>
          Math.abs(boxOf(candidate).redactArea.left - region.left) < 0.001,
      );
      return word
        ? [
            {
              index,
              pageIndex: region.pageIndex,
              failure: null,
              text: word.drawn,
              glyphCount: word.signs ?? Array.from(word.drawn).length,
              hiddenGlyphCount: 0,
            },
          ]
        : [];
    }),
  });
  let text = drawnAs;
  const finished = await putInReadingOrder(
    [
      {
        pageIndex: 0,
        text: drawnAs,
        width: WIDTH,
        height: HEIGHT,
        rotation: 0,
      },
    ],
    ask,
    (_, ordered) => {
      text = ordered;
    },
  );
  assert.equal(finished, true);
  return text;
};

/** The words as read, standing from right to left on one line. */
const line = (words: string[], more: Partial<Word>[] = []): Word[] => {
  let right = 500;
  return words.map((word, index) => {
    const drawn = /[\u0590-\u08ff]/u.test(word) ? turned(word) : word;
    right -= drawn.length * 5;
    const placed = { drawn, left: right, ...more[index] };
    right -= 5;
    return placed;
  });
};

const HEBREW = ["השוכר", "ישלם", "ביום"];
const ARABIC = ["يدفع", "المستأجر", "شهريا"];

test("words drawn from left to right, or in reading order, are read the same", async () => {
  for (const words of [HEBREW, ARABIC]) {
    const placed = line(words);
    const fromLeft = [...placed].reverse().map(({ drawn }) => drawn);
    const inReadingOrder = placed.map(({ drawn }) => drawn);
    for (const drawnAs of [fromLeft, inReadingOrder]) {
      assert.equal(await read(placed, drawnAs.join(" ")), words.join(" "));
    }
  }
});

test("numbers and Latin words inside a line keep their own direction", async () => {
  const words = ["תוך", "60", "יום", "לפי", "Lease", "2026"];
  const placed = line(words);
  // The Latin words stand from left to right among themselves.
  const [lease, year] = [placed[4], placed[5]];
  const left = year.left;
  lease.left = left;
  year.left = left + lease.drawn.length * 5 + 5;
  const drawnAs = [...placed]
    .sort((a, b) => a.left - b.left)
    .map(({ drawn }) => drawn)
    .join(" ");
  assert.equal(await read(placed, drawnAs), words.join(" "));
  const amount = line(["المبلغ", "1,250.50"]);
  assert.equal(
    await read(amount, "1,250.50 " + turned("المبلغ")),
    "المبلغ 1,250.50",
  );
});

test("lam and alef drawn as one sign stay together; the article is turned round", async () => {
  // One sign: the file already has the two letters in reading order.
  const peace = "سلام";
  assert.equal(
    await read([{ drawn: "ملاس", left: 100, signs: 3 }], "ملاس"),
    peace,
  );
  // Two signs, drawn backwards: the article.
  const book = "الكتاب";
  assert.equal(await read(line([book]), turned(book)), book);
  // Without a count, "no" alone stays as it is.
  assert.equal(await read([{ drawn: "لا", left: 100 }], "لا", false), "لا");
});

test("a page without places keeps its words, each turned round", async () => {
  const placed = line(HEBREW);
  const drawnAs = [...placed]
    .reverse()
    .map(({ drawn }) => drawn)
    .join(" ");
  assert.equal(await read(placed, drawnAs, false), HEBREW.join(" "));
});

test("a page in another script is not touched, and nothing is asked", async () => {
  assert.equal(hasRightToLeftLetters("Lease 60 days ١٢"), false);
  assert.equal(hasRightToLeftLetters("Lease שכר"), true);
  let asked = 0;
  let done = 0;
  const page = { width: 1, height: 1, rotation: 0 as const };
  await putInReadingOrder(
    [{ ...page, pageIndex: 0, text: "Lease (60 days)" }],
    async () => {
      asked += 1;
      return { kind: "stop" };
    },
    () => {
      done += 1;
    },
  );
  assert.deepEqual([asked, done], [0, 0]);
});

test("when the time is over, the page is not given out as finished", async () => {
  let done = 0;
  const finished = await putInReadingOrder(
    [
      {
        pageIndex: 0,
        text: turned("השוכר"),
        width: WIDTH,
        height: HEIGHT,
        rotation: 0,
      },
    ],
    async () => ({ kind: "stop" }),
    () => {
      done += 1;
    },
  );
  assert.equal(finished, false);
  assert.equal(done, 0);
});
