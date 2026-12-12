import type { PublicMessages } from "@/modules/public-links/i18n";

type PdfMessages = PublicMessages["viewer"]["pdf"];

export type PdfL10nResult =
  { text: string } | { attributes: Record<string, string> };

const toLabel = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

/**
 * Text for the pdf.js message ids DocKosha's viewer can show (the annotation
 * editor is off): page landmarks, note icons, comment buttons and popup
 * dates. Any other id returns null and is left alone.
 */
export const resolvePdfL10nMessage = (
  id: string,
  args: Record<string, unknown> | null,
  messages: PdfMessages,
  locale: string,
): PdfL10nResult | null => {
  switch (id) {
    case "pdfjs-page-landmark":
      return {
        attributes: { "aria-label": messages.page(toLabel(args?.page)) },
      };
    case "pdfjs-text-annotation-type":
      return {
        attributes: { alt: messages.textAnnotation(toLabel(args?.type)) },
      };
    case "pdfjs-show-comment-button":
      return { attributes: { title: messages.showComment } };
    case "pdfjs-annotation-date-time-string": {
      const time = Number(args?.dateObj);
      if (!Number.isFinite(time)) return null;
      return {
        text: new Intl.DateTimeFormat(locale, {
          dateStyle: "short",
          timeStyle: "medium",
        }).format(new Date(time)),
      };
    }
    default:
      return null;
  }
};

/** What the localizer reads each time it translates. */
export type PdfL10nSource = () => { messages: PdfMessages; locale: string };

/**
 * pdf.js's localization interface (`IL10n`), answered from the public
 * dictionary instead of pdf.js's bundled English. pdf.js marks elements with
 * `data-l10n-id`; this watches the roots it is given and fills those in.
 */
export type PdfViewerL10n = {
  getLanguage(): string;
  getDirection(): string;
  get(
    ids: string | string[],
    args?: Record<string, unknown> | null,
    fallback?: string,
  ): Promise<string>;
  translate(element: HTMLElement): Promise<void>;
  translateOnce(element: HTMLElement): Promise<void>;
  pause(): void;
  resume(): void;
  destroy(): Promise<void>;
  /** Re-translates every root, e.g. after the link's language changed. */
  refresh(): void;
};

const L10N_ID = "data-l10n-id";
const L10N_ARGS = "data-l10n-args";

const readArgs = (element: Element): Record<string, unknown> | null => {
  const raw = element.getAttribute(L10N_ARGS);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export const createPdfViewerL10n = (source: PdfL10nSource): PdfViewerL10n => {
  const roots = new Set<HTMLElement>();
  let observing = true;

  const translateElement = (element: Element): void => {
    const id = element.getAttribute(L10N_ID);
    if (!id) return;
    const { messages, locale } = source();
    const result = resolvePdfL10nMessage(
      id,
      readArgs(element),
      messages,
      locale,
    );
    if (!result) return;
    if ("text" in result) {
      if (element.textContent !== result.text) {
        element.textContent = result.text;
      }
      return;
    }
    for (const [name, value] of Object.entries(result.attributes)) {
      if (element.getAttribute(name) !== value) {
        element.setAttribute(name, value);
      }
    }
  };

  const translateTree = (root: Element): void => {
    translateElement(root);
    root.querySelectorAll(`[${L10N_ID}]`).forEach(translateElement);
  };

  const handleMutations = (mutations: MutationRecord[]): void => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes") {
        if (mutation.target instanceof Element) {
          translateElement(mutation.target);
        }
        continue;
      }
      mutation.addedNodes.forEach((node) => {
        if (node instanceof Element) translateTree(node);
      });
    }
  };

  const observer =
    typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver(handleMutations);

  const observe = (root: HTMLElement): void => {
    observer?.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [L10N_ID, L10N_ARGS],
    });
  };

  return {
    getLanguage: () => source().locale,
    getDirection: () => "ltr",
    async get(ids, args = null, fallback) {
      if (Array.isArray(ids)) return fallback ?? "";
      const { messages, locale } = source();
      const result = resolvePdfL10nMessage(ids, args, messages, locale);
      if (!result) return fallback ?? "";
      return "text" in result
        ? result.text
        : (Object.values(result.attributes)[0] ?? fallback ?? "");
    },
    async translate(element) {
      roots.add(element);
      if (observing) observe(element);
      translateTree(element);
    },
    async translateOnce(element) {
      translateTree(element);
    },
    // pdf.js pauses while it appends big layers (the text layer) that carry
    // no messages; anything already queued is translated first.
    pause() {
      if (!observing) return;
      observing = false;
      if (observer) handleMutations(observer.takeRecords());
      observer?.disconnect();
    },
    resume() {
      if (observing) return;
      observing = true;
      roots.forEach(observe);
    },
    async destroy() {
      observing = false;
      observer?.disconnect();
      roots.clear();
    },
    refresh() {
      roots.forEach(translateTree);
    },
  };
};
