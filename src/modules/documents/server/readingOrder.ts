import type {
  PageGeometry,
  PageTextOptions,
  PhraseResult,
  RegionText,
} from "@dockosha/provider-interface";

// Arabic and Hebrew page text in reading order.
//
// The engine returns text in the order a PDF draws it, and a PDF draws these
// scripts from left to right: the letters of a word come last to first. The
// order of the words depends on the program that made the file. Chrome draws a
// whole line from left to right, so its words come last to first too.
// LibreOffice draws one piece of a line after the other in reading order, and
// brackets and signs often after everything else. So no rule about the text
// alone gives the right order, and this file goes by the place on the page:
//
// 1. Cut the lines into pieces: words, numbers and single signs.
// 2. Ask the engine where each piece is (`phrases`), and sort each line of the
//    page from left to right. A space stands where there is a gap.
// 3. Read that line the way a person does. In a line that runs from right to
//    left, everything is turned round except what runs from left to right
//    inside it: Latin words and numbers. In a line that runs from left to
//    right, only its Arabic and Hebrew parts are turned round. This is the
//    Unicode bidirectional algorithm backwards, as far as it can be undone.
//
// Two details of drawn letters:
//
// - Lam and alef are drawn as one sign, and in some fonts lam and yeh too. Some
//   files name that sign with one character, which stays together by itself.
//   Others name it with the two letters in reading order, which must not be
//   turned round. But the article "al", drawn backwards, gives the same two
//   letters. The number of drawn signs in the word tells them apart
//   (`regions`). Where the number cannot be had, lam and alef at the start of a
//   word are taken for the article, and everywhere else for the one sign.
// - A bracket in a line from right to left is drawn mirrored. Some files name
//   the drawn sign, others the character that was typed. The page is read both
//   ways, and the way in which its brackets fit together counts.
//
// A page without such letters is not touched, and on other pages neither is a
// line in another script. A line of numbers follows the page around it.

export type OrderablePage = {
  pageIndex: number;
  text: string;
  /** Page box in points, before rotation. */
  width: number;
  height: number;
  rotation: PageGeometry["rotation"];
};

/** What the engine answers about places on pages. */
export type PlaceAnswer =
  | {
      kind: "ok";
      phrases: readonly PhraseResult[];
      regions: readonly RegionText[];
    }
  /** Too much for one call, or the call crashed the engine. */
  | { kind: "smaller" }
  /** Nothing more can be asked; the read as a whole ends. */
  | { kind: "stop" };

export type AskPlaces = (
  options: Pick<PageTextOptions, "pageIndexes" | "phrases" | "regions">,
) => Promise<PlaceAnswer>;

/** The engine's limits for one call. */
const PHRASES_PER_CALL = 200;
const PHRASE_LINES_PER_CALL = 1_800;
const REGIONS_PER_CALL = 800;
const PHRASE_MAX_CHARACTERS = 500;
const WORDS_PER_GROUP = 10 * PHRASES_PER_CALL;
/** A page with more is not a page of text. Without places, or as it is. */
const MAX_WORDS_PER_PAGE = 5_000;
const MAX_CHARACTERS_PER_PAGE = 300_000;

/** A gap wider than this many font sizes is a space. */
const SPACE_GAP = 0.12;
/** The engine's strip to redact runs from 0.1 to 0.45 font sizes. */
const STRIP_BOTTOM = 0.1;
const STRIP_HEIGHT = 0.35;

const ARABIC_OR_HEBREW = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}]/u;
const RTL_LETTER = /(?=\p{L})[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
const ARABIC_LETTER = /(?=\p{L})[\u0600-\u08ff\ufb50-\ufdff\ufe70-\ufefc]/u;
const LETTER = /\p{L}/u;
const MARK = /\p{M}/u;
const WORD_CHARACTER = /[\p{Alphabetic}\p{N}\p{M}_]/u;
const DIGIT = /\p{Nd}/u;
/** Scripts without spaces: the engine finds their words inside others too. */
const SPACELESS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Lao}\p{Script=Tibetan}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}]/u;

/** True for text that this file changes. */
export const hasRightToLeftLetters = (text: string): boolean =>
  ARABIC_OR_HEBREW.test(text);

// ---------------------------------------------------------------------------
// The form in which the engine compares a phrase with the page
// ---------------------------------------------------------------------------

const IGNORED =
  /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\p{Variation_Selector}/u;
const LIGATURE =
  /[\u0132\u0133\u01c4-\u01cc\u01f1-\u01f3\u0587\ufb00-\ufb06\ufb13-\ufb17\ufb4f-\ufbb1\ufbd3-\ufc5d\ufc64-\ufd3d\ufd50-\ufdc7\ufe80-\ufefc]/u;

const foldCharacter = (character: string): string => {
  if (IGNORED.test(character)) return "";
  if (/[\u2018-\u201b]/u.test(character)) return "'";
  if (/[\u201c-\u201f]/u.test(character)) return '"';
  if (/[\u00ad\u2010-\u2015\u2212]/u.test(character)) return "-";
  return character.normalize(LIGATURE.test(character) ? "NFKD" : "NFD");
};

const fold = (text: string): string =>
  // The second pass only puts several marks on one letter in order.
  Array.from(text, foldCharacter).join("").normalize("NFD");

/** Whether the engine can look for the phrase: it refuses an empty one. */
export const isSearchablePhrase = (text: string): boolean =>
  /\P{White_Space}/u.test(fold(text)) &&
  Array.from(text).length <= PHRASE_MAX_CHARACTERS;

// ---------------------------------------------------------------------------
// 1. Pieces
// ---------------------------------------------------------------------------

/** In points of the displayed page, from its top left corner. */
type Place = {
  left: number;
  right: number;
  baseline: number;
  fontSize: number;
};

type Piece = {
  text: string;
  /** Position on the page in drawing order. */
  drawn: number;
  /** The text the engine found right before it had no space in between. */
  joined: boolean;
  /** What the engine compares; null when it cannot find this piece. */
  key: string | null;
  place: Place | null;
};

type Line = {
  text: string;
  pieces: Piece[];
  /** Has Arabic or Hebrew, or only numbers and signs on such a page. */
  isTurned: boolean;
};

/** Between two digits these belong to the number. */
const NUMBER_JOINER = /[.,'\u2018-\u201b]/u;
const HYPHEN = /^[-\u00ad\u2010\u2011]$/u;

const cutToken = (token: string): string[] => {
  const characters = Array.from(token);
  const pieces: string[] = [];
  let word = "";
  characters.forEach((character, index) => {
    const inWord =
      WORD_CHARACTER.test(character) ||
      (word !== "" && IGNORED.test(character)) ||
      (NUMBER_JOINER.test(character) &&
        DIGIT.test(characters[index - 1] ?? "") &&
        DIGIT.test(characters[index + 1] ?? ""));
    if (inWord) {
      word += character;
      return;
    }
    if (word) pieces.push(word);
    word = "";
    pieces.push(character);
  });
  if (word) pieces.push(word);
  return pieces;
};

const cutPage = (text: string): Line[] => {
  let drawn = 0;
  const lines = text.split("\n").map((line): Line => {
    const pieces: Piece[] = [];
    for (const token of line.split(/\p{White_Space}+/u)) {
      cutToken(token).forEach((piece, index) => {
        const key = fold(piece);
        const findable =
          key !== "" &&
          !SPACELESS.test(piece) &&
          Array.from(piece).length <= PHRASE_MAX_CHARACTERS;
        pieces.push({
          text: piece,
          drawn,
          joined: index > 0,
          key: findable ? key : null,
          place: null,
        });
        drawn += 1;
      });
    }
    return { text: line, pieces, isTurned: hasRightToLeftLetters(line) };
  });

  lines.forEach((line, index) => {
    line.pieces.forEach((piece, at) => {
      // The engine keeps a mark with the character before it.
      const next = line.pieces[at + 1];
      if (
        next?.joined &&
        !WORD_CHARACTER.test(piece.text) &&
        MARK.test(Array.from(next.text)[0])
      ) {
        piece.key = null;
      }
    });
    // It reads a word broken with a hyphen at the end of a line as one word.
    const hyphen = line.pieces[line.pieces.length - 1];
    const before = line.pieces[line.pieces.length - 2];
    const after = lines[index + 1]?.pieces[0];
    if (!hyphen || !before || !after) return;
    const last = Array.from(before.text).at(-1) ?? "";
    const first = Array.from(after.text)[0];
    if (
      hyphen.joined &&
      HYPHEN.test(hyphen.text) &&
      WORD_CHARACTER.test(last) &&
      !/\p{N}/u.test(last) &&
      /(?=\p{Alphabetic})\P{Uppercase}/u.test(first)
    ) {
      before.key = null;
      after.key = null;
    }
  });
  return lines;
};

// ---------------------------------------------------------------------------
// 2. Places
// ---------------------------------------------------------------------------

/** One different piece of a page, with everywhere it is drawn. */
type Word = {
  page: PageWork;
  key: string;
  text: string;
  pieces: Piece[];
  /** The strip through its first place, in percent, for counting signs. */
  strip: { left: number; top: number; width: number; height: number } | null;
};

type PageWork = {
  page: OrderablePage;
  lines: Line[];
  /** Most of its letters are Arabic or Hebrew. */
  fromRight: boolean;
  /** Which of the two; numbers are written differently in them. */
  isArabic: boolean;
  words: Word[];
  /** Signs drawn for a word's letters, by key. */
  signs: Map<string, number>;
};

const startPage = (page: OrderablePage): PageWork => {
  const lines = cutPage(page.text);
  const letters = Array.from(page.text).filter((character) =>
    LETTER.test(character),
  );
  const turned = letters.filter((letter) => RTL_LETTER.test(letter));
  const work: PageWork = {
    page,
    lines,
    fromRight: 2 * turned.length >= letters.length,
    isArabic:
      2 * turned.filter((letter) => ARABIC_LETTER.test(letter)).length >=
      turned.length,
    words: [],
    signs: new Map(),
  };
  if (work.fromRight) {
    for (const line of lines) {
      if (line.pieces.length > 1 && !LETTER.test(line.text)) {
        line.isTurned = true;
      }
    }
  }
  // Only lines with such letters and their neighbours need places. A raised
  // number can stand in a line of its own next to the text it belongs to.
  const wanted = new Set<Piece>();
  lines.forEach((line, index) => {
    if (
      line.isTurned ||
      lines[index - 1]?.isTurned ||
      lines[index + 1]?.isTurned
    ) {
      line.pieces.forEach((piece) => wanted.add(piece));
    }
  });
  const byKey = new Map<string, Word>();
  const wantedKeys = new Set<string>();
  for (const piece of lines.flatMap((line) => line.pieces)) {
    if (piece.key === null) continue;
    if (wanted.has(piece)) wantedKeys.add(piece.key);
    const word = byKey.get(piece.key);
    if (word) word.pieces.push(piece);
    else {
      byKey.set(piece.key, {
        page: work,
        key: piece.key,
        text: piece.text,
        pieces: [piece],
        strip: null,
      });
    }
  }
  const words = [...byKey.values()].filter(({ key }) => wantedKeys.has(key));
  if (words.length <= MAX_WORDS_PER_PAGE && page.width > 0 && page.height > 0) {
    work.words = words;
  }
  return work;
};

const displayedSize = (page: OrderablePage) =>
  page.rotation === 90 || page.rotation === 270
    ? { width: page.height, height: page.width }
    : { width: page.width, height: page.height };

/** Notes where the word is drawn, when the engine found all of its pieces. */
const takePlaces = (word: Word, found: PhraseResult): void => {
  if (found.places.length !== word.pieces.length) return;
  const { width, height } = displayedSize(word.page.page);
  found.places.forEach(({ lines }, index) => {
    if (lines.length === 0) return;
    const strip = lines[0].redactArea;
    const fontSize = ((strip.height / 100) * height) / STRIP_HEIGHT;
    const left = Math.min(...lines.map(({ area }) => area.left));
    const right = Math.max(...lines.map(({ area }) => area.left + area.width));
    word.pieces[index].place = {
      left: (left / 100) * width,
      right: (right / 100) * width,
      baseline:
        ((strip.top + strip.height) / 100) * height + STRIP_BOTTOM * fontSize,
      fontSize,
    };
  });
  word.strip = found.places[0]?.lines[0]?.redactArea ?? null;
};

/** The words in groups that fit one engine call. */
const callsFor = (words: readonly Word[]): Word[][] => {
  const calls: Word[][] = [];
  let call: Word[] = [];
  let lines = 0;
  for (const word of words) {
    if (
      call.length > 0 &&
      (call.length >= PHRASES_PER_CALL ||
        lines + word.pieces.length > PHRASE_LINES_PER_CALL)
    ) {
      calls.push(call);
      call = [];
      lines = 0;
    }
    call.push(word);
    lines += word.pieces.length;
  }
  if (call.length > 0) calls.push(call);
  return calls;
};

const pagesOf = (words: readonly Word[]): number[] =>
  [...new Set(words.map(({ page }) => page.page.pageIndex))].sort(
    (a, b) => a - b,
  );

/**
 * Runs `ask` for each group. A group the engine cannot do is halved; a single
 * word it cannot do stays without an answer. False when the read has to end.
 */
const askInGroups = async (
  groups: Word[][],
  ask: (words: Word[]) => Promise<PlaceAnswer["kind"]>,
): Promise<boolean> => {
  const pending = [...groups];
  while (pending.length > 0) {
    const group = pending.shift() as Word[];
    const outcome = await ask(group);
    if (outcome === "stop") return false;
    if (outcome === "smaller" && group.length > 1) {
      const half = Math.ceil(group.length / 2);
      pending.unshift(group.slice(0, half), group.slice(half));
    }
  }
  return true;
};

const findPlaces = (words: readonly Word[], ask: AskPlaces) =>
  askInGroups(callsFor(words), async (group) => {
    const answer = await ask({
      pageIndexes: pagesOf(group),
      phrases: group.map(({ page, text }) => ({
        pageIndex: page.page.pageIndex,
        text,
      })),
    });
    if (answer.kind === "ok") {
      for (const found of answer.phrases) {
        const word = group[found.index];
        if (word) takePlaces(word, found);
      }
    }
    return answer.kind;
  });

/** Two letters that can be one drawn sign. */
const LETTER_PAIR = /\u0644[\u0622\u0623\u0625\u0627\u0649\u064a]/u;

/** Counts the drawn signs of words that have such a pair. */
const countSigns = (words: readonly Word[], ask: AskPlaces) => {
  const unsure = words.filter(
    ({ text, strip }) => strip !== null && LETTER_PAIR.test(text),
  );
  const groups: Word[][] = [];
  for (let start = 0; start < unsure.length; start += REGIONS_PER_CALL) {
    groups.push(unsure.slice(start, start + REGIONS_PER_CALL));
  }
  return askInGroups(groups, async (group) => {
    const answer = await ask({
      pageIndexes: pagesOf(group),
      regions: group.flatMap(({ page, strip }) =>
        strip ? [{ pageIndex: page.page.pageIndex, ...strip }] : [],
      ),
    });
    if (answer.kind === "ok") {
      for (const region of answer.regions) {
        const word = group[region.index];
        // Another word in the strip would be counted as well.
        if (word && region.text === word.text) {
          word.page.signs.set(
            word.key,
            region.glyphCount - region.hiddenGlyphCount,
          );
        }
      }
    }
    return answer.kind;
  });
};

// ---------------------------------------------------------------------------
// 3. Reading a line
// ---------------------------------------------------------------------------

type Unit = {
  text: string;
  /** `rtl`, `ltr`, `number`, `space`, or `sign` for everything else. */
  kind: "rtl" | "ltr" | "number" | "space" | "sign";
};

/**
 * Which pairs in the drawn word are one sign. The positions are those of the
 * lam, in drawing order, so the last one is the first of the word as read.
 */
const pairsDrawnAsOne = (
  characters: readonly string[],
  signs: number | undefined,
): Set<number> => {
  // How likely the pair is one sign, when only some of them can be.
  const likelihood = (position: number): number => {
    switch (characters[position + 1]) {
      case "\u0649": // Never stands before a lam.
        return 4;
      case "\u064a":
        return 1;
      case "\u0627":
        return position === characters.length - 2 ? 0 : 2;
      default: // An alef with a hamza is not the article's.
        return 3;
    }
  };
  const pairs = characters
    .flatMap((character, index) =>
      LETTER_PAIR.test(character + (characters[index + 1] ?? ""))
        ? [index]
        : [],
    )
    .sort((a, b) => likelihood(b) - likelihood(a) || b - a);
  const missing =
    signs === undefined
      ? -1
      : characters.filter((character) => !IGNORED.test(character)).length -
        signs;
  if (missing >= 0 && missing <= pairs.length) {
    return new Set(pairs.slice(0, missing));
  }
  // The two letters alone are the word for "no".
  return new Set(
    pairs.filter(
      (position) => likelihood(position) >= 2 || characters.length === 2,
    ),
  );
};

const unitsOf = (piece: Piece, signs: Map<string, number>): Unit[] => {
  const characters = Array.from(piece.text);
  const isRtl = characters.some((character) => RTL_LETTER.test(character));
  const pairs = isRtl
    ? pairsDrawnAsOne(
        characters,
        piece.key === null ? undefined : signs.get(piece.key),
      )
    : new Set<number>();
  const units: Unit[] = [];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];
    const last = units[units.length - 1];
    if (pairs.has(index)) {
      units.push({ text: character + characters[index + 1], kind: "rtl" });
      index += 1;
    } else if (RTL_LETTER.test(character)) {
      units.push({ text: character, kind: "rtl" });
    } else if (MARK.test(character) || IGNORED.test(character)) {
      // Drawn before its letter from right to left, after it elsewhere.
      if (isRtl) units.push({ text: character, kind: "rtl" });
      else if (last) last.text += character;
      else units.push({ text: character, kind: "sign" });
    } else if (LETTER.test(character)) {
      if (last?.kind === "ltr") last.text += character;
      else units.push({ text: character, kind: "ltr" });
    } else if (WORD_CHARACTER.test(character)) {
      if (last?.kind === "number" || last?.kind === "ltr") {
        last.text += character;
      } else units.push({ text: character, kind: "number" });
    } else if (last?.kind === "number" && NUMBER_JOINER.test(character)) {
      last.text += character;
    } else {
      units.push({ text: character, kind: "sign" });
    }
  }
  return units;
};

const MIRRORED: ReadonlyMap<string, string> = new Map(
  ["()", "[]", "{}", "<>", "«»", "‹›"].flatMap(([open, close]) => [
    [open, close],
    [close, open],
  ]),
);
const OPENING = "([{«‹";

/** One sign of the finished text; brackets are settled for a whole page. */
type Written = { text: string; bracket: boolean };

const plain = (unit: Unit): Written => ({ text: unit.text, bracket: false });

/** Signs that join two numbers into one, such as a date. */
const NUMBER_SIGN = /^[./:,\u066b\u066c]$/u;
/** Those do so in a Hebrew line only. */
const HEBREW_NUMBER_SIGN = /^[-+\u2212\u2010\u2011]$/u;
/** Belongs to the number it touches, in a Hebrew line only. */
const NUMBER_UNIT = /^[%‰$€£¥₪#°]$/u;

/**
 * The number that starts at `start`, with everything that belongs to it: its
 * end, exclusive, or `start` when there is none. Two numbers with a space
 * between them are two, but a date or a price is one.
 */
const numberEnd = (
  units: readonly Unit[],
  start: number,
  isArabic: boolean,
): number => {
  const isUnit = (index: number) =>
    !isArabic && NUMBER_UNIT.test(units[index]?.text ?? "");
  let end = start;
  while (isUnit(end)) end += 1;
  if (units[end]?.kind !== "number") return start;
  while (units[end]?.kind === "number") {
    end += 1;
    while (isUnit(end)) end += 1;
    const sign = units[end]?.text ?? "";
    if (
      units[end + 1]?.kind === "number" &&
      (NUMBER_SIGN.test(sign) || (!isArabic && HEBREW_NUMBER_SIGN.test(sign)))
    ) {
      end += 1;
    }
  }
  return end;
};

/**
 * What stands between two Arabic or Hebrew letters, in parts to be read from
 * the right. With Latin letters in it, everything from the first letter or
 * number to the last is one part. Else each number is one.
 */
const partsBetween = (
  units: readonly Unit[],
  isArabic: boolean,
): Written[][] => {
  const single = (unit: Unit): Written[] => [
    { text: unit.text, bracket: MIRRORED.has(unit.text) },
  ];
  const isRun = ({ kind }: Unit) => kind === "ltr" || kind === "number";
  if (units.some(({ kind }) => kind === "ltr")) {
    const first = units.findIndex(isRun);
    const last = units.findLastIndex(isRun);
    return [
      ...units.slice(0, first).map(single),
      units.slice(first, last + 1).map(plain),
      ...units.slice(last + 1).map(single),
    ];
  }
  const parts: Written[][] = [];
  let index = 0;
  while (index < units.length) {
    const end = numberEnd(units, index, isArabic);
    if (end > index) {
      parts.push(units.slice(index, end).map(plain));
      index = end;
      continue;
    }
    // Signs that could belong to a number, but have none after them.
    do {
      parts.push(single(units[index]));
      index += 1;
    } while (
      index < units.length &&
      NUMBER_UNIT.test(units[index - 1].text) &&
      NUMBER_UNIT.test(units[index].text)
    );
  }
  return parts;
};

/** Units from left to right, read from the right. */
const readFromRight = (
  units: readonly Unit[],
  isArabic: boolean,
): Written[] => {
  const parts: Written[][] = [];
  let index = 0;
  while (index < units.length) {
    if (units[index].kind === "rtl") {
      parts.push([plain(units[index])]);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < units.length && units[end].kind !== "rtl") end += 1;
    for (const part of partsBetween(units.slice(index, end), isArabic)) {
      parts.push(part);
    }
    index = end;
  }
  return parts.reverse().flat();
};

/** Units from left to right, read from the left. */
const readFromLeft = (units: readonly Unit[], isArabic: boolean): Written[] => {
  const written: Written[] = [];
  let index = 0;
  while (index < units.length) {
    if (units[index].kind !== "rtl") {
      written.push(plain(units[index]));
      index += 1;
      continue;
    }
    // As far as its last such letter before the next Latin one.
    let end = index + 1;
    let next = end;
    for (; next < units.length && units[next].kind !== "ltr"; next += 1) {
      if (units[next].kind === "rtl") end = next + 1;
    }
    for (const part of readFromRight(units.slice(index, end), isArabic)) {
      written.push(part);
    }
    for (const unit of units.slice(end, next)) written.push(plain(unit));
    index = next;
  }
  return written;
};

/**
 * Whether a line runs from right to left: when most of its letters do. Where
 * that differs from the rest of the page, the side on which the page's lines
 * start decides: a line that starts there in the page's own script follows the
 * page.
 */
const runsFromRight = (units: readonly Unit[], pageFromRight: boolean) => {
  const letters = units.filter(({ kind }) => kind === "rtl" || kind === "ltr");
  const count = (kind: Unit["kind"]) =>
    letters
      .filter((unit) => unit.kind === kind)
      .reduce((sum, { text }) => sum + text.length, 0);
  const lineFromRight = count("rtl") >= count("ltr");
  if (lineFromRight === pageFromRight) return lineFromRight;
  return pageFromRight
    ? letters[letters.length - 1]?.kind === "rtl"
    : letters[0]?.kind === "rtl";
};

// ---------------------------------------------------------------------------
// Lines of the page
// ---------------------------------------------------------------------------

/** What stands side by side on the page, from one or more drawn lines. */
type Row = {
  lines: Line[];
  /** Null when no place is known: the pieces then stay as drawn. */
  place: Place | null;
};

/** The space of both, on the baseline of the one with the larger letters. */
const together = (a: Place, b: Place): Place => ({
  ...(b.fontSize > a.fontSize ? b : a),
  left: Math.min(a.left, b.left),
  right: Math.max(a.right, b.right),
});

/** Where a drawn line stands; null without places or for turned text. */
const placeOfLine = (line: Line): Place | null => {
  let all: Place | null = null;
  let highest = Infinity;
  let lowest = -Infinity;
  for (const { place } of line.pieces) {
    if (!place) continue;
    highest = Math.min(highest, place.baseline);
    lowest = Math.max(lowest, place.baseline);
    all = all ? together(all, place) : place;
  }
  return all && lowest - highest <= 0.8 * all.fontSize ? all : null;
};

/**
 * Whether two lines, drawn one after the other, are one line of the page. The
 * engine starts a new line at every step up or down, also at a raised number.
 */
const standSideBySide = (a: Place, b: Place): boolean => {
  const [large, small] = a.fontSize >= b.fontSize ? [a, b] : [b, a];
  const up = large.baseline - small.baseline;
  if (Math.abs(up) <= 0.25 * large.fontSize) return true;
  const gap = Math.max(a.left, b.left) - Math.min(a.right, b.right);
  return (
    small.fontSize <= 0.8 * large.fontSize &&
    up > -0.35 * large.fontSize &&
    up < 0.8 * large.fontSize &&
    gap <= large.fontSize
  );
};

const rowsOf = (lines: readonly Line[]): Row[] => {
  const rows: Row[] = [];
  for (const line of lines) {
    const place = placeOfLine(line);
    const row = rows[rows.length - 1];
    if (row?.place && place && standSideBySide(row.place, place)) {
      row.lines.push(line);
      row.place = together(row.place, place);
    } else {
      rows.push({ lines: [line], place });
    }
  }
  return rows;
};

type Placed = {
  piece: Piece;
  left: number;
  right: number;
};

/**
 * The pieces of a row from left to right. One the engine did not find stands
 * next to the piece it was drawn after, or else before.
 */
const fromLeftToRight = (row: Row): Placed[] => {
  const pieces = row.lines.flatMap((line) => line.pieces);
  if (!row.place) {
    return pieces.map((piece) => ({ piece, left: 0, right: 0 }));
  }
  // The nearest place before and after each piece, in drawing order.
  const before: (Place | null)[] = [];
  let nearest: Place | null = null;
  for (const { place } of pieces) {
    before.push(nearest);
    nearest = place ?? nearest;
  }
  const after: (Place | null)[] = [];
  nearest = null;
  for (const { place } of [...pieces].reverse()) {
    after.push(nearest);
    nearest = place ?? nearest;
  }
  after.reverse();

  const placed = pieces.map((piece, index): Placed => {
    if (piece.place) {
      return { piece, left: piece.place.left, right: piece.place.right };
    }
    const belongsToNext = !piece.joined && pieces[index + 1]?.joined;
    const next = after[index];
    const edge =
      next && (belongsToNext || !before[index])
        ? next.left
        : (before[index]?.right ?? 0);
    return { piece, left: edge, right: edge };
  });
  return placed.sort(
    (a, b) => a.left - b.left || a.piece.drawn - b.piece.drawn,
  );
};

const spaceBetween = (a: Placed, b: Placed): boolean => {
  const [first, second] =
    a.piece.drawn < b.piece.drawn ? [a.piece, b.piece] : [b.piece, a.piece];
  const drawnTogether = second.drawn === first.drawn + 1;
  if (drawnTogether && second.joined) return false;
  if (!a.piece.place || !b.piece.place) return true;
  const fontSize = Math.min(a.piece.place.fontSize, b.piece.place.fontSize);
  return b.left - a.right > SPACE_GAP * fontSize;
};

/** The row as it is read, or null when it stays as it is. */
const readRow = (row: Row, work: PageWork): Written[] | null => {
  if (!row.lines.some(({ isTurned }) => isTurned)) return null;
  const units: Unit[] = [];
  const placed = fromLeftToRight(row);
  placed.forEach((current, index) => {
    if (index > 0 && spaceBetween(placed[index - 1], current)) {
      units.push({ text: " ", kind: "space" });
    }
    units.push(...unitsOf(current.piece, work.signs));
  });
  return runsFromRight(units, work.fromRight)
    ? readFromRight(units, work.isArabic)
    : readFromLeft(units, work.isArabic);
};

/** How many brackets have no partner. */
const looseBrackets = (brackets: readonly string[]): number => {
  const open: string[] = [];
  let loose = 0;
  for (const bracket of brackets) {
    if (OPENING.includes(bracket)) open.push(bracket);
    else if (open[open.length - 1] === MIRRORED.get(bracket)) open.pop();
    else loose += 1;
  }
  return loose + open.length;
};

/** Drawn forms of Arabic and Hebrew letters; one long phrase stays a sign. */
const DRAWN_FORM = /[\ufb1d-\ufdf9\ufe70-\ufefc]/gu;

/** Ordinary letters for drawn forms, and each mark after its letter. */
const withOrdinaryLetters = (text: string): string =>
  text
    .replace(DRAWN_FORM, (form) => {
      const letters = form.normalize("NFKC");
      return letters.length > 1 ? letters.trimStart() : letters;
    })
    .replace(/(^|[^\p{L}\p{M}])(\p{M}+)((?=\p{L})[\u0590-\u08ff])/gu, "$1$3$2");

/** Ends the work on a page whose places are known. */
const finishPage = (work: PageWork): string => {
  const rows = rowsOf(work.lines).map((row) => ({
    row,
    read: readRow(row, work),
  }));

  const brackets = rows.flatMap(({ read }) =>
    (read ?? []).filter(({ bracket }) => bracket).map(({ text }) => text),
  );
  const mirrored = (bracket: string) => MIRRORED.get(bracket) ?? bracket;
  const drawnMirrored =
    looseBrackets(brackets.map(mirrored)) <= looseBrackets(brackets);

  return rows
    .map(({ row, read }) =>
      read
        ? withOrdinaryLetters(
            read
              .map(({ text, bracket }) =>
                bracket && drawnMirrored ? mirrored(text) : text,
              )
              .join(""),
          ).trim()
        : row.lines.map(({ text }) => text).join("\n"),
    )
    .join("\n");
};

/**
 * Puts pages into reading order. `done` receives each finished page, in no
 * order; a page without Arabic or Hebrew letters is not given to it. False
 * when `ask` ended the read before all pages were done.
 */
export const putInReadingOrder = async (
  pages: readonly OrderablePage[],
  ask: AskPlaces,
  done: (pageIndex: number, text: string) => void,
): Promise<boolean> => {
  const waiting: OrderablePage[] = [];
  for (const page of pages) {
    if (!hasRightToLeftLetters(page.text)) continue;
    if (page.text.length <= MAX_CHARACTERS_PER_PAGE) waiting.push(page);
    else done(page.pageIndex, page.text);
  }
  let start = 0;
  while (start < waiting.length) {
    // Full engine calls: each one opens the whole file again.
    const group: PageWork[] = [];
    let words = 0;
    while (start < waiting.length) {
      const work = startPage(waiting[start]);
      if (group.length > 0 && words + work.words.length > WORDS_PER_GROUP) {
        break;
      }
      group.push(work);
      words += work.words.length;
      start += 1;
    }
    const all = group.flatMap((work) => work.words);
    if (!(await findPlaces(all, ask))) return false;
    if (!(await countSigns(all, ask))) return false;
    for (const work of group) done(work.page.pageIndex, finishPage(work));
  }
  return true;
};
