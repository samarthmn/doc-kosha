import "server-only";

import type {
  DocumentProcessingProvider,
  PageReadReason,
  PageText as EnginePageText,
  PhraseResult,
} from "@dockosha/provider-interface";
import { z } from "zod";

import { documentProcessingProvider } from "@/server/documentProcessing/provider";
import type { EngineFailure } from "@/server/engineErrors";
import {
  createOperationDeadline,
  remainingOperationTimeMs,
  type OperationDeadline,
} from "@/server/operationDeadline";
import {
  serviceConflict,
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  classifyPageEngineFailure,
  downloadPermittedRendition,
  MAX_ENGINE_CRASHES_PER_READ,
  pageBatchProblem,
  recheckPermittedRendition,
  resolvePermittedRendition,
  type DocumentRendition,
  type PermittedRendition,
  type PermittedRenditionDeps,
} from "@/modules/documents/server/permittedRendition";
import {
  hasRightToLeftLetters,
  isSearchablePhrase,
  putInReadingOrder,
  type AskPlaces,
} from "@/modules/documents/server/readingOrder";
import {
  isVersionRef,
  type VersionRef,
} from "@/modules/documents/server/versionRef";

// Native text of a document's current version (Pre-AI item 16).
//
// Reads only the permitted rendition (see permittedRendition.ts): a PDF's own
// file, or an Office file's converted PDF, never the original upload. The
// engine returns visible text only: invisible text (render mode 3), clipped,
// covered and off-page glyphs are left out and only counted. A page where it
// is not certain what a reader sees gives no text at all. Redacted content
// is gone because redaction replaces the file. Text and page images are
// optional engine capabilities: an engine without them answers
// `engine_unsupported`. Arabic and Hebrew are put into reading order
// (readingOrder.ts).
//
// A picture file has one page without text, whose reason is `scan`. The file is
// not opened for that.
//
// One status per document:
// - `ok`: every returned page has visible text or is blank;
// - `image_only_pages`: at least one returned page has no visible text but
//   draws something (a scan, outlined text) or could not be read: recognition
//   would be needed to read it. Each such page carries one `reason`;
// - `unsupported_format`: no readable PDF rendition (an audio or video file, or
//   a PDF the engine cannot open);
// - `not_converted`: an Office file whose conversion has not completed or
//   failed;
// - `engine_unsupported`: the engine does not offer page text;
// - `not_accessible`: missing, in another workspace, being deleted, or the
//   caller cannot read it.
//
// A page over an engine limit, or one that crashes the engine, is unreadable on
// its own (`too_complex`) and the other pages are still read. Limits of the
// whole document, deadlines, storage and other engine faults are service
// failures, never a partial answer.
//
// `findPhrases` says where words stand on their pages, from the same file and
// with the same checks.

export const PAGE_TEXT_OPERATION_TIMEOUT_MS = 90_000;
/** The engine reads at most 2,000 pages per call. */
export const PAGE_TEXT_PAGES_PER_ENGINE_CALL = 2_000;
/** Single pages over an engine limit before the whole document gives up. */
const MAX_TOO_COMPLEX_PAGES = 64;
const MAX_PHRASES = 200;

export type DocumentReadStatus =
  | "ok"
  | "image_only_pages"
  | "unsupported_format"
  | "not_converted"
  | "engine_unsupported"
  | "not_accessible";

export type PageRotation = 0 | 90 | 180 | 270;

export type DocumentPageText = {
  /** Zero-based. */
  pageIndex: number;
  /** Visible text only, lines separated by "\n". */
  text: string;
  hasVisibleText: boolean;
  /** No visible text, but at least one visible image. */
  imageOnly: boolean;
  /**
   * `text` is not all there is to read: the page draws something without text
   * (images, outlined text) or could not be read. Never true for a blank page.
   */
  needsRecognition: boolean;
  /** Why `text` is not everything; set exactly when `needsRecognition` is. */
  reason: PageReadReason | null;
  /** A comment or form field a reader can see has text; it is not in `text`. */
  hasCommentText: boolean;
  /** Draws nothing visible. */
  empty: boolean;
  /** Page box in PDF points, before rotation; 0 when it could not be read. */
  width: number;
  height: number;
  /** Clockwise display rotation. */
  rotation: PageRotation;
  /** Glyphs left out of `text` (invisible, clipped, covered, off-page, unmapped). */
  omittedCharacters: number;
  /** Why the page could not be read; null when it was read. */
  failure: "unsupported" | "too_large" | "unreadable" | null;
};

export type PageTextAnswer =
  | {
      status: "ok" | "image_only_pages";
      versionRef: VersionRef;
      rendition: DocumentRendition;
      /** Pages in the document, not only in the answer. */
      pageCount: number;
      pages: DocumentPageText[];
    }
  | {
      status: Exclude<DocumentReadStatus, "ok" | "image_only_pages">;
    };

export type PageTextOptions = {
  /** Zero-based, inclusive. Omitted: every page. */
  pages?: { from: number; to: number };
};

type PageTextProvider = Pick<
  DocumentProcessingProvider,
  "capabilities" | "pageCount"
> & {
  pageText: NonNullable<DocumentProcessingProvider["pageText"]>;
};

export type PageTextDeps = PermittedRenditionDeps & {
  provider?: PageTextProvider;
  timeoutMs?: number;
};

const pageRangeSchema = z
  .object({
    from: z.number().int().min(0).max(1_000_000),
    to: z.number().int().min(0).max(1_000_000),
  })
  .strict()
  .refine((range) => range.from <= range.to, {
    message: "`from` must not be after `to`",
  });

const optionsSchema = z.object({ pages: pageRangeSchema.optional() }).strict();

const status = (
  value: Exclude<DocumentReadStatus, "ok" | "image_only_pages">,
): ServiceResult<{ text: PageTextAnswer }> =>
  serviceOk({ text: { status: value } });

const timedOut = () =>
  serviceFailure(
    504,
    "TIMEOUT",
    "Reading the document took too long. Please try again.",
  );

const invalidResult = () =>
  serviceFailure(
    502,
    "ENGINE_FAILED",
    "The document processor returned an invalid result.",
  );

/**
 * The reason to look at the page as a picture.
 *
 * The app's own converter draws some scripts, such as Arabic, Hebrew and Hindi,
 * as shapes and puts their letters under them as invisible text. The engine
 * leaves invisible text out, rightly, and gives no reason as long as the page
 * has other text. Without one, those words would be missing without a sign. In
 * a converted file such a page counts as one whose letters are not all known.
 */
const reasonOf = (
  page: Pick<EnginePageText, "reason" | "leftOut">,
  rendition: DocumentRendition,
): PageReadReason | null =>
  page.reason ??
  (rendition === "converted" && page.leftOut.invisible > 0
    ? "unknown_letters"
    : null);

const toPageText = (
  page: EnginePageText,
  rendition: DocumentRendition,
): DocumentPageText => {
  const leftOut = page.leftOut;
  const reason = reasonOf(page, rendition);
  return {
    pageIndex: page.pageIndex,
    // A page the engine could not read carries no text at all.
    text: page.failure ? "" : page.text,
    hasVisibleText: page.failure ? false : page.hasVisibleText,
    imageOnly: page.failure ? false : page.imageOnly,
    needsRecognition: page.failure
      ? true
      : page.needsRecognition || reason !== null,
    reason,
    hasCommentText: page.hasCommentText,
    empty: page.failure ? false : page.empty,
    width: page.page?.box.width ?? 0,
    height: page.page?.box.height ?? 0,
    rotation: page.page?.rotation ?? 0,
    omittedCharacters:
      leftOut.invisible +
      leftOut.clipped +
      leftOut.covered +
      leftOut.outsidePage +
      leftOut.unmapped,
    failure: page.failure?.kind ?? null,
  };
};

/** A page that is over an engine limit or crashes the engine, on its own. */
const tooComplexPage = (pageIndex: number): DocumentPageText => ({
  pageIndex,
  text: "",
  hasVisibleText: false,
  imageOnly: false,
  needsRecognition: true,
  reason: "too_complex",
  hasCommentText: false,
  empty: false,
  width: 0,
  height: 0,
  rotation: 0,
  omittedCharacters: 0,
  failure: "too_large",
});

/** The one page of a picture file. Its size is not known here. */
const picturePage = (): DocumentPageText => ({
  pageIndex: 0,
  text: "",
  hasVisibleText: false,
  imageOnly: true,
  needsRecognition: true,
  reason: "scan",
  hasCommentText: false,
  empty: false,
  width: 0,
  height: 0,
  rotation: 0,
  omittedCharacters: 0,
  failure: null,
});

/** The text of a picture file. */
export const pictureText = (): DocumentTextProgress => ({
  pageCount: 1,
  pages: [picturePage()],
  unordered: new Set(),
});

/** `ok` when nothing on these pages is left to recognize. */
export const statusOfPages = (
  pages: readonly DocumentPageText[],
): "ok" | "image_only_pages" =>
  pages.some((page) => page.needsRecognition) ? "image_only_pages" : "ok";

export const pageOutsideDocument = (pageCount: number) =>
  serviceInvalidInput(
    `The page range is outside the document (pages 0 to ${pageCount - 1}).`,
  );

export const documentChanged = () =>
  serviceConflict(
    "The document changed while it was being read. Please try again.",
    "VERSION_CHANGED",
  );

const pageNumbers = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, offset) => from + offset);

// ---------------------------------------------------------------------------
// Reading pages
// ---------------------------------------------------------------------------

/** What was read of a document so far. */
export type DocumentTextProgress = {
  pageCount: number;
  /** In page order. */
  pages: DocumentPageText[];
  /** Pages whose words are not in reading order yet; empty when finished. */
  unordered: Set<number>;
};

type UnreadStatus = Exclude<DocumentReadStatus, "ok" | "image_only_pages">;

/** A step's result, the document's one status, or a service failure. */
type Step<Value> =
  | { kind: "done"; value: Value }
  | { kind: "status"; status: UnreadStatus }
  | { kind: "failed"; failure: ServiceFailure };

const done = <Value>(value: Value): Step<Value> => ({ kind: "done", value });
const failed = (failure: ServiceFailure): Step<never> => ({
  kind: "failed",
  failure,
});

type OpenedPdf = {
  bytes: Uint8Array;
  pageCount: number;
  provider: PageTextProvider;
  remaining: () => number;
};

const openPdf = async (
  rendition: PermittedRendition,
  deadline: OperationDeadline,
  deps: PageTextDeps,
): Promise<Step<OpenedPdf>> => {
  const provider: PageTextProvider =
    deps.provider ?? documentProcessingProvider;
  // Checked before the download so an engine without the operation costs
  // no storage read.
  if (!provider.capabilities.has("page_text")) {
    return { kind: "status", status: "engine_unsupported" };
  }
  const downloaded = await downloadPermittedRendition(
    rendition,
    { deadline, operation: "page_text" },
    deps,
  );
  if (!downloaded.ok) return failed(downloaded);

  const remaining = () => remainingOperationTimeMs(deadline);
  if (remaining() <= 0) return failed(timedOut());
  const counted = await provider.pageCount(downloaded.bytes, remaining());
  if (!counted.ok) {
    const outcome = classifyPageEngineFailure(counted, "page_text");
    return outcome.kind === "status" ? outcome : failed(outcome.failure);
  }
  if (counted.pageCount <= 0) {
    return { kind: "status", status: "unsupported_format" };
  }
  return done({
    bytes: downloaded.bytes,
    pageCount: counted.pageCount,
    provider,
    remaining,
  });
};

/**
 * Reads the pages, in the order given. A batch that is over an engine limit or
 * crashes the engine is split in half; a single page that does is reported as
 * too complex.
 */
const readPages = async (
  pdf: OpenedPdf,
  rendition: DocumentRendition,
  wanted: readonly number[],
): Promise<Step<DocumentPageText[]>> => {
  const pending: number[][] = [];
  for (
    let start = 0;
    start < wanted.length;
    start += PAGE_TEXT_PAGES_PER_ENGINE_CALL
  ) {
    pending.push(wanted.slice(start, start + PAGE_TEXT_PAGES_PER_ENGINE_CALL));
  }
  const pages: DocumentPageText[] = [];
  let tooComplex = 0;
  let crashes = 0;
  while (pending.length > 0) {
    const pageIndexes = pending.shift() as number[];
    if (pdf.remaining() <= 0) return failed(timedOut());
    const result = await pdf.provider.pageText(pdf.bytes, {
      pageIndexes,
      timeoutMs: pdf.remaining(),
    });
    if (!result.ok) {
      const outcome = classifyPageEngineFailure(result, "page_text");
      if (outcome.kind === "status") return outcome;
      const problem = pageBatchProblem(result);
      if (!problem) return failed(outcome.failure);
      if (problem === "crash") {
        crashes += 1;
        if (crashes > MAX_ENGINE_CRASHES_PER_READ) {
          return failed(outcome.failure);
        }
      }
      if (pageIndexes.length > 1) {
        const half = Math.ceil(pageIndexes.length / 2);
        pending.unshift(pageIndexes.slice(0, half), pageIndexes.slice(half));
        continue;
      }
      tooComplex += 1;
      if (tooComplex > MAX_TOO_COMPLEX_PAGES) return failed(outcome.failure);
      pages.push(tooComplexPage(pageIndexes[0]));
      continue;
    }
    const byIndex = new Map(result.pages.map((page) => [page.pageIndex, page]));
    for (const pageIndex of pageIndexes) {
      const page = byIndex.get(pageIndex);
      if (!page) return failed(invalidResult());
      pages.push(toPageText(page, rendition));
    }
  }
  return done(pages);
};

/** These say nothing about the document; the same call may work later. */
const PASSING_FAILURES: ReadonlySet<EngineFailure["code"]> = new Set([
  "deadline_exceeded",
  "queue_busy",
  "worker_boot_failed",
  "engine_unavailable",
]);

/**
 * Puts the words of the unordered pages into reading order. When it ends
 * early, the finished pages keep their order and the others stay unordered.
 */
const orderPages = async (
  pdf: OpenedPdf,
  progress: DocumentTextProgress,
): Promise<ServiceFailure | null> => {
  let failure: ServiceFailure | null = null;
  const ask: AskPlaces = async (options) => {
    if (pdf.remaining() <= 0) {
      failure = timedOut();
      return { kind: "stop" };
    }
    const result = await pdf.provider.pageText(pdf.bytes, {
      ...options,
      timeoutMs: pdf.remaining(),
    });
    if (result.ok) {
      return { kind: "ok", phrases: result.phrases, regions: result.regions };
    }
    if (pageBatchProblem(result) === "over_limit") return { kind: "smaller" };
    const outcome = classifyPageEngineFailure(result, "page_text");
    if (
      outcome.kind === "failure" &&
      PASSING_FAILURES.has(outcome.engineFailure.code)
    ) {
      failure = outcome.failure;
      return { kind: "stop" };
    }
    // The page itself was read. Without places its lines are read in the order
    // in which they are drawn, so one crash here does not cost the document.
    return { kind: "ok", phrases: [], regions: [] };
  };

  const positions = new Map(
    progress.pages.map((page, position) => [page.pageIndex, position]),
  );
  await putInReadingOrder(
    progress.pages.filter((page) => progress.unordered.has(page.pageIndex)),
    ask,
    (pageIndex, text) => {
      const position = positions.get(pageIndex);
      if (position !== undefined) {
        progress.pages[position] = { ...progress.pages[position], text };
      }
      progress.unordered.delete(pageIndex);
    },
  );
  return failure;
};

const unorderedPages = (pages: readonly DocumentPageText[]): Set<number> =>
  new Set(
    pages
      .filter((page) => hasRightToLeftLetters(page.text))
      .map((page) => page.pageIndex),
  );

/**
 * Reads the text of a rendition the caller may read: every page, or those that
 * `choosePages` names. The caller of this function checks access again before
 * it answers.
 *
 * `goOn` is what an earlier read left unfinished. `onUnfinished` gets that
 * when time runs out after the text was read: only the order is missing then.
 */
export const readRenditionText = async (
  rendition: PermittedRendition,
  options: {
    choosePages?: (
      pageCount: number,
    ) => ServiceResult<{ pageIndexes: number[] }>;
    goOn?: DocumentTextProgress;
    onUnfinished?: (progress: DocumentTextProgress) => void;
  },
  deps: PageTextDeps = {},
): Promise<Step<DocumentTextProgress>> => {
  const opened = await openPdf(
    rendition,
    createOperationDeadline(deps.timeoutMs ?? PAGE_TEXT_OPERATION_TIMEOUT_MS),
    deps,
  );
  if (opened.kind !== "done") return opened;
  const pdf = opened.value;

  let progress = options.goOn;
  if (!progress) {
    let wanted: number[];
    if (options.choosePages) {
      const chosen = options.choosePages(pdf.pageCount);
      if (!chosen.ok) return failed(chosen);
      wanted = chosen.pageIndexes;
    } else {
      wanted = pageNumbers(0, pdf.pageCount - 1);
    }
    const read = await readPages(pdf, rendition.rendition, wanted);
    if (read.kind !== "done") return read;
    progress = {
      pageCount: pdf.pageCount,
      pages: read.value,
      unordered: unorderedPages(read.value),
    };
  }
  const stopped = await orderPages(pdf, progress);
  if (stopped) {
    options.onUnfinished?.(progress);
    return failed(stopped);
  }
  return done(progress);
};

/** Access and version once more, after slow work and before an answer. */
export const checkBeforeAnswer = async <Value extends object>(
  caller: ServiceCaller,
  rendition: PermittedRendition,
  answer: ServiceResult<Value>,
  unavailable: (status: UnreadStatus) => ServiceResult<Value>,
  deps: PermittedRenditionDeps,
): Promise<ServiceResult<Value>> => {
  const recheck = await recheckPermittedRendition(caller, rendition, deps);
  if (!recheck.ok) return recheck;
  if (recheck.recheck.kind === "unavailable") {
    return unavailable(recheck.recheck.status);
  }
  if (recheck.recheck.kind === "changed") return documentChanged();
  return answer;
};

/**
 * The visible text of the current version's permitted rendition, for the
 * caller's user. Answers `{ ok: true, text }` with one status per document;
 * `ok: false` for an invalid caller or input, a document over the limits, a
 * timeout, a missing file, a storage or engine fault, or a document that
 * changed while it was read (409 `VERSION_CHANGED`).
 */
export const getPageText = async (
  caller: ServiceCaller,
  documentId: string,
  options: PageTextOptions = {},
  deps: PageTextDeps = {},
): Promise<ServiceResult<{ text: PageTextAnswer }>> => {
  const parsedOptions = optionsSchema.safeParse(options);
  if (!parsedOptions.success) {
    return serviceInvalidInput("The page range is not valid.");
  }
  const range = parsedOptions.data.pages;

  const resolved = await resolvePermittedRendition(caller, documentId, deps, {
    pictures: true,
  });
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return status(resolved.lookup.status);
  }
  const rendition = resolved.lookup.rendition;
  const answer = (progress: DocumentTextProgress) =>
    serviceOk({
      text: {
        status: statusOfPages(progress.pages),
        versionRef: rendition.versionRef,
        rendition: rendition.rendition,
        pageCount: progress.pageCount,
        pages: progress.pages,
      },
    });

  if (rendition.content === "picture") {
    if (range && range.to > 0) return pageOutsideDocument(1);
    return answer(pictureText());
  }

  const read = await readRenditionText(
    rendition,
    {
      choosePages: (pageCount) => {
        const from = range?.from ?? 0;
        const to = range?.to ?? pageCount - 1;
        if (from >= pageCount || to >= pageCount) {
          return pageOutsideDocument(pageCount);
        }
        return serviceOk({ pageIndexes: pageNumbers(from, to) });
      },
    },
    deps,
  );
  if (read.kind === "status") return status(read.status);
  if (read.kind === "failed") return read.failure;
  return checkBeforeAnswer(caller, rendition, answer(read.value), status, deps);
};

// ---------------------------------------------------------------------------
// Finding phrases
// ---------------------------------------------------------------------------

export type DocumentPhrase = {
  /** Zero-based. */
  pageIndex: number;
  /** 1 to 500 characters. */
  text: string;
};

export type FoundPhrases =
  | {
      status: "ok";
      versionRef: VersionRef;
      /** One entry for each phrase, in the order asked for. */
      phrases: PhraseResult[];
    }
  | { status: UnreadStatus };

const phrasesSchema = z
  .object({
    versionRef: z.string().refine(isVersionRef),
    phrases: z
      .array(
        z
          .object({
            pageIndex: z.number().int().min(0).max(1_000_000),
            text: z.string().refine(isSearchablePhrase),
          })
          .strict(),
      )
      .max(MAX_PHRASES),
  })
  .strict();

type NumberedPhrase = DocumentPhrase & { index: number };

/** A phrase on a page that could not be searched to the end. */
const notSearched = (
  { index, pageIndex }: NumberedPhrase,
  reason: PageReadReason,
): PhraseResult => ({ index, pageIndex, reason, places: [] });

/**
 * Looks for the phrases in one engine call, and in smaller ones when that is
 * over a limit or crashes. A single phrase that still fails is answered as not
 * searched, so it is never mistaken for one that is not on the page.
 */
const searchPhrases = async (
  pdf: OpenedPdf,
  rendition: DocumentRendition,
  phrases: readonly NumberedPhrase[],
): Promise<Step<PhraseResult[]>> => {
  const pending: NumberedPhrase[][] = phrases.length > 0 ? [[...phrases]] : [];
  const found: PhraseResult[] = [];
  let crashes = 0;
  while (pending.length > 0) {
    const batch = pending.shift() as NumberedPhrase[];
    if (pdf.remaining() <= 0) return failed(timedOut());
    const result = await pdf.provider.pageText(pdf.bytes, {
      pageIndexes: [...new Set(batch.map(({ pageIndex }) => pageIndex))].sort(
        (a, b) => a - b,
      ),
      phrases: batch.map(({ pageIndex, text }) => ({ pageIndex, text })),
      timeoutMs: pdf.remaining(),
    });
    if (!result.ok) {
      const outcome = classifyPageEngineFailure(result, "page_text");
      if (outcome.kind === "status") return outcome;
      const problem = pageBatchProblem(result);
      if (!problem) return failed(outcome.failure);
      if (problem === "crash") {
        crashes += 1;
        if (crashes > MAX_ENGINE_CRASHES_PER_READ) {
          return failed(outcome.failure);
        }
      }
      if (batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        pending.unshift(batch.slice(0, half), batch.slice(half));
      } else {
        found.push(notSearched(batch[0], "too_complex"));
      }
      continue;
    }
    const pages = new Map(result.pages.map((page) => [page.pageIndex, page]));
    const matches = new Map(
      result.phrases.map((match) => [match.index, match]),
    );
    for (const [position, phrase] of batch.entries()) {
      const page = pages.get(phrase.pageIndex);
      const match = matches.get(position);
      if (!page || match?.pageIndex !== phrase.pageIndex) {
        return failed(invalidResult());
      }
      found.push({
        index: phrase.index,
        pageIndex: phrase.pageIndex,
        reason: match.reason ?? reasonOf(page, rendition),
        places: match.places,
      });
    }
  }
  return done(found.sort((a, b) => a.index - b.index));
};

/**
 * Where up to 200 phrases stand on their pages, for the caller's user. Refuses
 * another version than the current one (409 `VERSION_CHANGED`) and a page past
 * the end. On a picture file nothing can be found.
 */
export const findPhrases = async (
  caller: ServiceCaller,
  documentId: string,
  options: { versionRef: string; phrases: readonly DocumentPhrase[] },
  deps: PageTextDeps = {},
): Promise<ServiceResult<{ found: FoundPhrases }>> => {
  const parsed = phrasesSchema.safeParse(options);
  if (!parsed.success) {
    return serviceInvalidInput(
      `Name the version and at most ${MAX_PHRASES} phrases of 1 to 500 characters.`,
    );
  }
  const phrases = parsed.data.phrases.map((phrase, index) => ({
    ...phrase,
    index,
  }));
  const unread = (
    value: UnreadStatus,
  ): ServiceResult<{ found: FoundPhrases }> =>
    serviceOk({ found: { status: value } });

  const resolved = await resolvePermittedRendition(caller, documentId, deps, {
    pictures: true,
  });
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return unread(resolved.lookup.status);
  }
  const rendition = resolved.lookup.rendition;
  if (parsed.data.versionRef !== rendition.versionRef) return documentChanged();
  const answer = (
    found: PhraseResult[],
  ): ServiceResult<{ found: FoundPhrases }> =>
    serviceOk({
      found: {
        status: "ok",
        versionRef: rendition.versionRef,
        phrases: found,
      },
    });
  const isOutside = (pageCount: number) =>
    phrases.some(({ pageIndex }) => pageIndex >= pageCount);

  if (rendition.content === "picture") {
    if (isOutside(1)) return pageOutsideDocument(1);
    return answer(phrases.map((phrase) => notSearched(phrase, "scan")));
  }

  const opened = await openPdf(
    rendition,
    createOperationDeadline(deps.timeoutMs ?? PAGE_TEXT_OPERATION_TIMEOUT_MS),
    deps,
  );
  if (opened.kind === "status") return unread(opened.status);
  if (opened.kind === "failed") return opened.failure;
  if (isOutside(opened.value.pageCount)) {
    return pageOutsideDocument(opened.value.pageCount);
  }
  const found = await searchPhrases(opened.value, rendition.rendition, phrases);
  if (found.kind === "status") return unread(found.status);
  if (found.kind === "failed") return found.failure;
  return checkBeforeAnswer(
    caller,
    rendition,
    answer(found.value),
    unread,
    deps,
  );
};
