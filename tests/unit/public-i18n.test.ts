import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  formatPublicFileSize,
  formatPublicPercent,
  getPublicMessages,
  pickPublicErrorMessage,
  VIDEO_JS_LABELS,
} from "@/modules/public-links/i18n";
import {
  normalizePublicLanguageTag,
  PUBLIC_LANGUAGE_VALUES,
  type PublicLanguage,
} from "@/modules/public-links/types";

// The metadata module reaches the service client, whose env schema is parsed
// on import; give it local placeholders before loading it.
Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
});

const metadataModule = import("@/modules/public-links/server/metadata");
const contextModule = import("@/modules/public-links/PublicMessagesContext");
const pdfL10nModule = import("@/components/documents/pdf/engine/pdfViewerL10n");
const recoveryModule = import("@/components/public/publicChunkRecoveryScript");

const readSource = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

const TRANSLATED_LANGUAGES = PUBLIC_LANGUAGE_VALUES.filter(
  (language): language is Exclude<PublicLanguage, "en"> => language !== "en",
);

type Leaf = string | ((...args: never[]) => string);
type Tree = { readonly [key: string]: Tree | Leaf | readonly string[] };

const isTree = (value: unknown): value is Tree =>
  typeof value === "object" && value !== null && !Array.isArray(value);

test("the four dictionaries have the same keys at every depth", () => {
  const english = getPublicMessages("en") as unknown as Tree;

  assert.deepEqual(Object.keys(english).sort(), [
    "comments",
    "common",
    "cookieBanner",
    "dataRoom",
    "document",
    "emails",
    "header",
    "messages",
    "metadata",
    "nda",
    "player",
    // Sprint 3 (task 16): the background room ZIP panel.
    "roomZip",
    "viewer",
  ]);

  const compare = (reference: unknown, other: unknown, at: string): void => {
    if (isTree(reference)) {
      assert.ok(isTree(other), `${at} is not a group`);
      assert.deepEqual(
        Object.keys(other).sort(),
        Object.keys(reference).sort(),
        `${at} has different keys`,
      );
      for (const key of Object.keys(reference)) {
        compare(reference[key], other[key], `${at}.${key}`);
      }
      return;
    }
    if (Array.isArray(reference)) {
      assert.ok(Array.isArray(other), `${at} is not a list`);
      assert.equal(other.length, reference.length, `${at} length differs`);
      return;
    }
    assert.equal(typeof other, typeof reference, `${at} has another type`);
    if (typeof reference === "string") {
      assert.ok((other as string).trim().length > 0, `${at} is empty`);
    }
  };

  for (const language of TRANSLATED_LANGUAGES) {
    compare(english, getPublicMessages(language), language);
  }
});

test("the viewer messages V1 to V4 keep the approved English copy", () => {
  const { messages } = getPublicMessages("en");
  assert.equal(
    messages.previewFailed,
    "This file can't be shown here. Please contact the person who shared it.",
  );
  assert.equal(
    messages.previewFailedCanDownload,
    "This file can't be shown here. You can download it or contact the person who shared it.",
  );
  assert.equal(messages.downloadFile, "Download file");
  assert.equal(
    messages.watermarkFailed,
    "This file can't be shown because its watermark couldn't be added. Please contact the person who shared it.",
  );
  assert.equal(messages.roomListFailed, "This room's files couldn't load.");
  assert.equal(messages.tryAgain, "Try again");
});

// Words that are the same in English and the translation. Each entry names
// one value, so a new untranslated string can never hide behind it.
const COGNATES: Record<
  Exclude<PublicLanguage, "en">,
  Record<string, string>
> = {
  fr: {
    "dataRoom.actions": "« Actions » is the French column heading too",
    "viewer.pdf.pages": "« Pages » is the French word for pages",
    "viewer.pdf.page": "« Page 3 » is French as well",
    "viewer.resources.doc.label": "« Document » is French",
    "viewer.resources.image.label": "« Image » is French",
    "player.videoJs.Pause": "« Pause » is the French player label",
    "player.videoJs.Magenta": "a colour name shared by all four languages",
    "player.videoJs.Cyan": "the French colour name",
    "player.videoJs.Transparent": "the French adjective",
    "player.videoJs.Opaque": "the French adjective",
  },
  es: {
    "player.videoJs.Magenta": "a colour name shared by all four languages",
    "player.videoJs.Color": "« Color » is Spanish",
  },
  de: {
    "header.feedback": "„Feedback“ is the usual German word",
    "dataRoom.name": "„Name“ is German",
    "viewer.resources.video.label": "„Video“ is German",
    "player.videoJs.Pause": "„Pause“ is the German player label",
    "player.videoJs.LIVE": "German broadcasts say „LIVE“",
    "player.videoJs.Magenta": "a colour name shared by all four languages",
    "player.videoJs.Cyan": "the German colour name",
    "player.videoJs.Transparent": "the German adjective",
  },
};

// Brand names, abbreviations, numbers, units and placeholders are the same in
// every language.
const SHARED_TOKENS = [
  "DocKosha",
  "PDF",
  "OK",
  "Email",
  "E-Mail",
  "ZIP",
  "B",
  "KB",
  "MB",
  "GB",
  "TB",
  "x1",
  "x2",
  "x3",
  "x4",
];

const isOnlySharedTokens = (value: string): boolean => {
  let rest = value.replace(/\{\d+\}/g, " ");
  for (const token of SHARED_TOKENS) {
    rest = rest.replace(
      new RegExp(`(?<![\\p{L}\\p{N}])${token}(?![\\p{L}\\p{N}])`, "gu"),
      " ",
    );
  }
  return !/[\p{L}]/u.test(rest);
};

const SAMPLE_ARGUMENTS: unknown[][] = [
  ["x1", "x2", "x3", "x4"],
  [null, "x2", "x3", "x4"],
  [1],
  [2],
  [5],
  ["doc"],
  ["image"],
  ["video"],
  ["audio"],
  ["NOT_FOUND"],
  ["EXPIRED"],
  ["REVOKED"],
  ["INVALID_DOMAIN"],
  ["EMAIL_OTP_REQUIRED"],
  ["ALC_NOT_ALLOWED"],
  ["NDA_SIGN_REQUIRED"],
  ["BANDWIDTH_LIMIT_REACHED"],
];

test("no fr, es or de value equals its English value except the allowlist", () => {
  const english = getPublicMessages("en") as unknown as Tree;

  for (const language of TRANSLATED_LANGUAGES) {
    const translated = getPublicMessages(language) as unknown as Tree;
    const allowed = COGNATES[language];
    const used = new Set<string>();
    const untranslated: string[] = [];

    const check = (path: string, en: string, other: string): void => {
      if (en !== other) return;
      if (isOnlySharedTokens(en)) return;
      if (path in allowed) {
        used.add(path);
        return;
      }
      untranslated.push(`${path}: ${JSON.stringify(en)}`);
    };

    const walk = (en: unknown, other: unknown, at: string): void => {
      if (isTree(en)) {
        for (const key of Object.keys(en)) {
          walk(en[key], (other as Tree)[key], at ? `${at}.${key}` : key);
        }
        return;
      }
      if (Array.isArray(en)) {
        en.forEach((value, index) =>
          check(`${at}[${index}]`, value, (other as string[])[index]),
        );
        return;
      }
      if (typeof en === "function") {
        for (const args of SAMPLE_ARGUMENTS) {
          let pair: [string, string];
          try {
            pair = [
              (en as (...values: unknown[]) => string)(...args),
              (other as (...values: unknown[]) => string)(...args),
            ];
          } catch {
            continue;
          }
          check(at, pair[0], pair[1]);
        }
        return;
      }
      check(at, en as string, other as string);
    };

    walk(english, translated, "");
    assert.deepEqual(untranslated, [], `${language} has English values`);
    assert.deepEqual(
      Object.keys(allowed).filter((entry) => !used.has(entry)),
      [],
      `${language} allowlist names values that are translated now`,
    );
  }
});

const videoJsDistribution = path.join(
  process.cwd(),
  "node_modules/video.js/dist",
);

// Strings video.js passes through `localize`, collected from the installed
// package: its English dictionary plus every literal label in its code.
const collectVideoJsLabels = (): Set<string> => {
  const labels = new Set<string>(
    Object.keys(
      JSON.parse(
        readFileSync(path.join(videoJsDistribution, "lang/en.json"), "utf8"),
      ) as Record<string, string>,
    ),
  );
  const code = readFileSync(
    path.join(videoJsDistribution, "video.cjs.js"),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const literal = "'((?:[^'\\\\]|\\\\.)*)'";
  const patterns = [
    `\\blocalize\\(\\s*${literal}`,
    `\\bcontrolText\\(\\s*${literal}`,
    `\\bcontrolText_\\s*=\\s*${literal}`,
    `\\blabelText_\\s*=\\s*${literal}`,
    `\\blegendText:\\s*${literal}`,
    `\\blabel:\\s*${literal}`,
  ];
  // Pieces of labels built at run time and the names of metadata tracks,
  // which video.js never shows.
  const notShown = new Set([
    "",
    ", opens ",
    "Timed Metadata",
    "segment-metadata",
  ]);
  for (const pattern of patterns) {
    for (const match of code.matchAll(new RegExp(pattern, "g"))) {
      if (!notShown.has(match[1])) labels.add(match[1]);
    }
  }
  return labels;
};

test("every video.js label the player uses has a translation in every language", () => {
  const used = collectVideoJsLabels();
  assert.ok(used.size >= 95, `found only ${used.size} video.js labels`);
  assert.deepEqual(
    [...new Set<string>(VIDEO_JS_LABELS)].sort(),
    [...used].sort(),
    "VIDEO_JS_LABELS must match the labels of the installed video.js",
  );

  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const labels = getPublicMessages(language).player.videoJs as Record<
      string,
      string
    >;
    for (const label of used) {
      assert.equal(
        typeof labels[label],
        "string",
        `${language} has no "${label}"`,
      );
      assert.ok(labels[label].trim(), `${language} "${label}" is empty`);
    }
  }
  assert.equal(
    getPublicMessages("de").player.videoJs[
      "progress bar timing: currentTime={1} duration={2}"
    ],
    "{1} von {2}",
  );
});

test("the video player registers the link's labels and always names its language", () => {
  const source = readSource(
    "src/components/documents/renderers/VideoViewer.tsx",
  );
  assert.match(source, /videojs\.addLanguage\(/);
  assert.match(source, /\blanguage: playerLanguage\b/);
  assert.ok(
    source.indexOf("videojs.addLanguage(") <
      source.indexOf("videojs(videoRef.current, options)"),
    "labels must be registered before the player is created",
  );
});

test("buildPublicMetadata returns each language's own title and description", async () => {
  const { buildPublicMetadata } = await metadataModule;
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const { metadata } = getPublicMessages(language);
    const cases = [
      [
        "document",
        metadata.documentViewerTitle,
        metadata.documentViewerDescription,
      ],
      [
        "data_room",
        metadata.dataRoomViewerTitle,
        metadata.dataRoomViewerDescription,
      ],
      [
        "secure_link",
        metadata.secureViewerLinkTitle,
        metadata.secureViewerLinkDescription,
      ],
    ] as const;
    for (const [kind, title, description] of cases) {
      const built = buildPublicMetadata({ kind, language, canonical: "/x" });
      assert.equal(built.title, title, `${language} ${kind} title`);
      assert.equal(built.description, description, `${language} ${kind}`);
    }
  }
  const spanish = buildPublicMetadata({
    kind: "document",
    language: "es",
    canonical: "/x",
  });
  assert.equal(spanish.title, "Visor de documentos");
  assert.equal(spanish.description, "Visor público seguro de documentos");
  const german = buildPublicMetadata({
    kind: "data_room",
    language: "de",
    canonical: "/x",
  });
  assert.equal(german.title, "Datenraum-Anzeige");
  assert.equal(german.description, "Sichere öffentliche Datenraum-Anzeige");
});

test("a file inside a room asks for the room link's language", async () => {
  const { getPublicLinkLanguageLookup } = await metadataModule;
  assert.deepEqual(
    getPublicLinkLanguageLookup({
      linkId: "link",
      documentId: "doc",
      dataRoomId: "room",
    }),
    { linkId: "link", dataRoomId: "room" },
  );
  assert.deepEqual(
    getPublicLinkLanguageLookup({ linkId: "link", documentId: "doc" }),
    { linkId: "link", documentId: "doc" },
  );
  for (const page of [
    "src/app/d/[document-id]/[link-id]/page.tsx",
    "src/app/r/[dataRoomId]/[linkId]/[docId]/page.tsx",
  ]) {
    assert.match(readSource(page), /getPublicLinkLanguageLookup\(/, page);
  }
});

test("viewer components read English without a provider and the link's language inside one", async () => {
  const { PublicMessagesProvider, usePublicLanguage, usePublicMessages } =
    await contextModule;
  const Probe: React.FC = () => {
    const messages = usePublicMessages();
    return React.createElement(
      "span",
      { "data-language": usePublicLanguage() },
      messages.viewer.pdf.search,
    );
  };

  assert.equal(
    renderToStaticMarkup(React.createElement(Probe)),
    '<span data-language="en">Search</span>',
  );
  const markup = renderToStaticMarkup(
    React.createElement(PublicMessagesProvider, {
      language: "de",
      children: React.createElement(Probe),
    }),
  );
  assert.match(markup, /^<div lang="de" data-dk-public-shell="">/);
  assert.match(markup, /<span data-language="de">Suchen<\/span>/);
});

test("the cookie banner and the error screen follow <html lang>", () => {
  assert.equal(normalizePublicLanguageTag("fr"), "fr");
  assert.equal(normalizePublicLanguageTag("de-DE"), "de");
  assert.equal(normalizePublicLanguageTag("ES"), "es");
  assert.equal(normalizePublicLanguageTag("pt-BR"), "en");
  assert.equal(normalizePublicLanguageTag(""), "en");
  assert.equal(normalizePublicLanguageTag(null), "en");

  const banner = readSource("src/components/policies/CookieConsentBanner.tsx");
  assert.match(banner, /useDocumentPublicLanguage\(\)/);
  assert.doesNotMatch(banner, />\s*Privacy Preferences\s*</);
  assert.doesNotMatch(banner, /aria-label="/);
  const errorScreen = readSource(
    "src/components/public/PublicRouteErrorScreen.tsx",
  );
  assert.match(errorScreen, /<PublicMessagesProvider/);
  assert.doesNotMatch(errorScreen, /Something went wrong/);
});

test("file sizes and percentages are written the link's way", () => {
  assert.equal(formatPublicFileSize(1536, "en"), "1.5 KB");
  assert.equal(formatPublicFileSize(1536, "fr"), "1,5 Ko");
  assert.equal(formatPublicFileSize(1536, "de"), "1,5 KB");
  assert.equal(formatPublicFileSize(12 * 1024 * 1024, "es"), "12 MB");
  assert.equal(formatPublicFileSize(512, "fr"), "512 o");
  assert.equal(formatPublicFileSize(0, "en"), "0 B");
  assert.equal(formatPublicFileSize(null, "de"), "—");
  assert.equal(formatPublicPercent(1.25, "en"), "125%");
  assert.match(formatPublicPercent(1.25, "de"), /^125\s%$/u);
  assert.match(formatPublicPercent(0.5, "fr"), /^50\s%$/u);
});

test("server error text reaches English viewers only", () => {
  assert.equal(
    pickPublicErrorMessage("en", "Too many requests", "fallback"),
    "Too many requests",
  );
  assert.equal(
    pickPublicErrorMessage("fr", "Too many requests", "fallback"),
    "fallback",
  );
  assert.equal(pickPublicErrorMessage("en", "  ", "fallback"), "fallback");
  assert.equal(pickPublicErrorMessage("de", undefined, "fallback"), "fallback");
});

test("pdf.js page landmarks, annotation labels and dates come from the dictionary", async () => {
  const { resolvePdfL10nMessage } = await pdfL10nModule;
  const { pdf } = getPublicMessages("de").viewer;

  assert.deepEqual(
    resolvePdfL10nMessage("pdfjs-page-landmark", { page: 3 }, pdf, "de"),
    { attributes: { "aria-label": "Seite 3" } },
  );
  assert.deepEqual(
    resolvePdfL10nMessage(
      "pdfjs-text-annotation-type",
      { type: "Comment" },
      pdf,
      "de",
    ),
    { attributes: { alt: "[Comment-Anmerkung]" } },
  );
  assert.deepEqual(
    resolvePdfL10nMessage("pdfjs-show-comment-button", null, pdf, "de"),
    { attributes: { title: "Kommentar anzeigen" } },
  );
  const date = Date.UTC(2026, 11, 13, 9, 30, 0);
  assert.deepEqual(
    resolvePdfL10nMessage(
      "pdfjs-annotation-date-time-string",
      { dateObj: date },
      pdf,
      "de",
    ),
    {
      text: new Intl.DateTimeFormat("de", {
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date(date)),
    },
  );
  assert.equal(
    resolvePdfL10nMessage("pdfjs-editor-ink-button", null, pdf, "de"),
    null,
  );

  const engine = readSource(
    "src/components/documents/pdf/engine/MozillaPdfViewer.tsx",
  );
  assert.match(engine, /l10n: pdfL10n/);
  assert.match(engine, /pdfL10n\.translate\(container\)/);
});

test("the chunk recovery prompt carries every language's copy", async () => {
  const { publicChunkRecoveryScript } = await recoveryModule;
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const { viewer } = getPublicMessages(language);
    assert.ok(
      publicChunkRecoveryScript.includes(
        JSON.stringify(viewer.chunkRecoveryMessage).slice(1, -1),
      ),
      `${language} recovery message`,
    );
    assert.ok(
      publicChunkRecoveryScript.includes(
        JSON.stringify(viewer.routeError.reload).slice(1, -1),
      ),
      `${language} reload label`,
    );
  }
  assert.match(publicChunkRecoveryScript, /data-dk-public-shell/);
});

test("French and Spanish viewer texts say data room, never another word for it", () => {
  // Owner's decision 3 (Sprint 2): one word for "data room" in every language.
  const source = readFileSync(
    path.join(process.cwd(), "src/modules/public-links/i18n.ts"),
    "utf8",
  );
  for (const other of [/espaces? sécurisés?/i, /salas? de datos/i]) {
    assert.doesNotMatch(source, other);
  }
  const fr = getPublicMessages("fr");
  const es = getPublicMessages("es");
  assert.equal(fr.common.loadingDataRoom, "Chargement de votre data room...");
  assert.equal(
    fr.dataRoom.verifyEmailDescription,
    "Vérifiez votre adresse mail pour accéder à cette data room.",
  );
  assert.equal(
    fr.dataRoom.browseSharedContent,
    "Parcourez les dossiers et documents partagés dans cette data room.",
  );
  assert.equal(fr.dataRoom.resourcePlainName, "cette data room");
  assert.equal(es.dataRoom.resourcePlainName, "este data room");
});
