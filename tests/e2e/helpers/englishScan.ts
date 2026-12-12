import type { Page } from "@playwright/test";
import { getPublicMessages } from "../../../src/modules/public-links/i18n";
import type { PublicLanguage } from "../../../src/modules/public-links/types";

/** The languages a public link can speak besides English. */
export type TranslatedLanguage = Exclude<PublicLanguage, "en">;

export const TRANSLATED_LANGUAGES: readonly TranslatedLanguage[] = [
  "fr",
  "es",
  "de",
];

/** One piece of text a visitor or a screen reader meets on the page. */
export type CollectedText = { source: string; text: string };

export type EnglishFinding = {
  /** Where the text was found, e.g. `<button aria-label>`. */
  source: string;
  /** The English dictionary value or list word that was found. */
  english: string;
  text: string;
};

/**
 * Common English words of viewer, player and cookie-banner copy. A word that
 * the language's own dictionary also uses (a loanword such as "Feedback" or
 * "Video" in German) is not counted for that language, so the list only
 * catches text that did not come from the dictionary.
 */
export const ENGLISH_WORDS: readonly string[] = [
  // Words that make up English sentences.
  "the",
  "and",
  "of",
  "to",
  "is",
  "it",
  "on",
  "or",
  "no",
  "off",
  "not",
  "yes",
  "are",
  "was",
  "be",
  "by",
  "at",
  "as",
  "if",
  "an",
  "in",
  "all",
  "any",
  "red",
  "your",
  "you",
  "with",
  "this",
  "that",
  "please",
  "from",
  "into",
  "could",
  "couldn't",
  "can't",
  "cannot",
  "don't",
  "isn't",
  "there",
  "here",
  "have",
  "been",
  "will",
  "would",
  "should",
  "which",
  "what",
  "when",
  "where",
  "while",
  "other",
  "only",
  // The document viewer.
  "loading",
  "search",
  "previous",
  "next",
  "page",
  "pages",
  "zoom",
  "fit",
  "width",
  "actual",
  "rotate",
  "left",
  "right",
  "download",
  "print",
  "share",
  "shared",
  "open",
  "close",
  "show",
  "hide",
  "sidebar",
  "outline",
  "attachments",
  "attachment",
  "bookmarks",
  "bookmark",
  "thumbnails",
  "match",
  "matches",
  "case",
  "whole",
  "words",
  "results",
  "found",
  "nothing",
  "untitled",
  "folder",
  "folders",
  "file",
  "files",
  "size",
  "actions",
  "empty",
  "back",
  "more",
  "browse",
  "view",
  "viewer",
  "watch",
  "listen",
  "preview",
  "processing",
  "ready",
  "refresh",
  "reload",
  "retry",
  "again",
  "try",
  "error",
  "failed",
  "unable",
  "something",
  "wrong",
  "unavailable",
  "supported",
  "unsupported",
  "contact",
  "person",
  "sender",
  "owner",
  // Gates and forms.
  "email",
  "address",
  "password",
  "verification",
  "verify",
  "verified",
  "code",
  "send",
  "resend",
  "enter",
  "submit",
  "unlock",
  "continue",
  "change",
  "required",
  "protected",
  "access",
  "expired",
  "revoked",
  "invalid",
  "link",
  "agreement",
  "sign",
  "signature",
  "name",
  // The header and comments.
  "feedback",
  "comments",
  "comment",
  "reply",
  "resolve",
  "resolved",
  "reopen",
  "thread",
  "delete",
  "deleted",
  "questions",
  "frequently",
  "powered",
  "workspace",
  // The players.
  "play",
  "pause",
  "mute",
  "unmute",
  "muted",
  "volume",
  "fullscreen",
  "exit",
  "picture",
  "captions",
  "subtitles",
  "chapters",
  "descriptions",
  "audio",
  "track",
  "settings",
  "speed",
  "playback",
  "progress",
  "remaining",
  "duration",
  "current",
  "time",
  "seek",
  "live",
  "stream",
  "media",
  "video",
  "player",
  "dialog",
  "window",
  "modal",
  "text",
  "background",
  "color",
  "opacity",
  "font",
  "reset",
  "done",
  // The cookie banner.
  "privacy",
  "cookies",
  "analytics",
  "session",
  "recording",
  "customize",
  "preferences",
  "save",
  "reject",
  "accept",
  "cancel",
  "manage",
];

// Stands in for a function's arguments, so its fixed text can be read.
const ARGUMENT = "\u0000";
// Counts pick plural branches; categories pick per-file-type copy.
const SAMPLE_ARGUMENTS: readonly unknown[] = [
  ARGUMENT,
  1,
  2,
  "doc",
  "image",
  "video",
  "audio",
];

const containsWord = (text: string, word: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "u").test(text);

/** Every piece of fixed text in a dictionary, functions included. */
const dictionaryTexts = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") {
    out.push(value);
  } else if (typeof value === "function") {
    const fn = value as (...args: unknown[]) => unknown;
    for (const sample of SAMPLE_ARGUMENTS) {
      try {
        const result = fn(
          ...Array.from({ length: Math.max(fn.length, 1) }, () => sample),
        );
        if (typeof result !== "string") continue;
        // A category name written into the text is the sample, not copy.
        if (
          typeof sample === "string" &&
          sample !== ARGUMENT &&
          containsWord(result, sample)
        ) {
          continue;
        }
        out.push(...result.split(ARGUMENT));
      } catch {
        // A function that needs real values (a date) is read by its siblings.
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) dictionaryTexts(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) dictionaryTexts(item, out);
  }
  return out;
};

const normalize = (text: string): string =>
  text.replace(/’/g, "'").replace(/\s+/g, " ").trim().toLowerCase();

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const phrasePattern = (phrase: string): RegExp =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`,
    "u",
  );

const wordsOf = (text: string): string[] =>
  normalize(text).match(/[\p{L}][\p{L}']*/gu) ?? [];

type LanguageScan = {
  phrases: { english: string; pattern: RegExp }[];
  words: ReadonlySet<string>;
};

const scans = new Map<TranslatedLanguage, LanguageScan>();

const englishPhrases = dictionaryTexts(getPublicMessages("en"))
  // "Loading…" and "Loading" are the same leak.
  .map((text) =>
    normalize(text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")),
  )
  .filter((text) => text.replace(/[^\p{L}]/gu, "").length >= 3)
  .filter((text) => text.length >= 4)
  .filter((text) => !text.includes("undefined"));

const scanFor = (language: TranslatedLanguage): LanguageScan => {
  const cached = scans.get(language);
  if (cached) return cached;

  const ownTexts = dictionaryTexts(getPublicMessages(language)).map(normalize);
  const ownText = ownTexts.join("\n");
  const ownWords = new Set(ownTexts.flatMap(wordsOf));
  const phrases = [...new Set(englishPhrases)]
    // A value the language shares ("Document" in French) is not a leak.
    .filter((english) => !phrasePattern(english).test(ownText))
    .map((english) => ({ english, pattern: phrasePattern(english) }));
  const words = new Set(ENGLISH_WORDS.filter((word) => !ownWords.has(word)));

  const scan = { phrases, words };
  scans.set(language, scan);
  return scan;
};

/** English text in what the page shows, for a page in `language`. */
export const findEnglish = (
  texts: readonly CollectedText[],
  language: TranslatedLanguage,
): EnglishFinding[] => {
  const { phrases, words } = scanFor(language);
  const findings: EnglishFinding[] = [];
  for (const { source, text } of texts) {
    const normalized = normalize(text);
    const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 160);
    for (const { english, pattern } of phrases) {
      if (normalized.includes(english) && pattern.test(normalized)) {
        findings.push({ source, english, text: excerpt });
      }
    }
    for (const word of new Set(wordsOf(normalized))) {
      if (words.has(word))
        findings.push({ source, english: word, text: excerpt });
    }
  }
  return findings;
};

const COLLECTED_ATTRIBUTES = [
  "aria-label",
  "aria-valuetext",
  "aria-description",
  "aria-roledescription",
  "title",
  "alt",
  "placeholder",
] as const;

/**
 * The text on the page: the visible text (screen-reader-only text included),
 * the labels of every element, the tab title and the meta description.
 */
export const collectPageText = async (page: Page): Promise<CollectedText[]> =>
  await page.evaluate(
    (attributes) => {
      const texts: { source: string; text: string }[] = [
        { source: "tab title", text: document.title },
        {
          source: "meta description",
          text:
            document
              .querySelector('meta[name="description"]')
              ?.getAttribute("content") ?? "",
        },
        { source: "visible text", text: document.body.innerText },
      ];
      const selector = attributes.map((name) => `[${name}]`).join(",");
      for (const element of Array.from(document.querySelectorAll(selector))) {
        for (const name of attributes) {
          const value = element.getAttribute(name);
          if (value) {
            texts.push({
              source: `<${element.tagName.toLowerCase()} ${name}>`,
              text: value,
            });
          }
        }
      }
      return texts.filter((entry) => entry.text.trim().length > 0);
    },
    COLLECTED_ATTRIBUTES as unknown as string[],
  );
