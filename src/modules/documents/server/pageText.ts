import "server-only";

import type {
  DocumentProcessingProvider,
  PageReadReason,
  PageText as EnginePageText,
} from "@dockosha/provider-interface";
import { z } from "zod";

import { documentProcessingProvider } from "@/server/documentProcessing/provider";
import {
  createOperationDeadline,
  remainingOperationTimeMs,
} from "@/server/operationDeadline";
import {
  serviceConflict,
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  type ServiceCaller,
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
  type PermittedRenditionDeps,
} from "@/modules/documents/server/permittedRendition";
import type { VersionRef } from "@/modules/documents/server/versionRef";

// Native text of a document's current version (Pre-AI item 16).
//
// Reads only the permitted rendition (see permittedRendition.ts): a PDF's own
// file, or an Office file's converted PDF, never the original upload. The
// engine returns visible text only: invisible text (render mode 3), clipped,
// covered and off-page glyphs are left out and only counted. A page where it
// is not certain what a reader sees gives no text at all. Redacted content
// is gone because redaction replaces the file. Text and page images are
// optional engine capabilities: the pinned 0.0.29 release answers
// `engine_unsupported`.
//
// One status per document:
// - `ok`: every returned page has visible text or is blank;
// - `image_only_pages`: at least one returned page has no visible text but
//   draws something (a scan, outlined text) or could not be read: recognition
//   would be needed to read it. Each such page carries one `reason`;
// - `unsupported_format`: no readable PDF rendition (an image, audio or video
//   file, or a PDF the engine cannot open);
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

export const PAGE_TEXT_OPERATION_TIMEOUT_MS = 90_000;
/** The engine reads at most 2,000 pages per call. */
export const PAGE_TEXT_PAGES_PER_ENGINE_CALL = 2_000;
/** Single pages over an engine limit before the whole document gives up. */
const MAX_TOO_COMPLEX_PAGES = 64;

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
   * No visible text, and the page draws something (images, outlined text)
   * or could not be read. Never true for a blank page.
   */
  needsRecognition: boolean;
  /** Why the page has no usable text; set exactly when `needsRecognition` is. */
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

const toPageText = (page: EnginePageText): DocumentPageText => {
  const leftOut = page.leftOut;
  return {
    pageIndex: page.pageIndex,
    // A page the engine could not read carries no text at all.
    text: page.failure ? "" : page.text,
    hasVisibleText: page.failure ? false : page.hasVisibleText,
    imageOnly: page.failure ? false : page.imageOnly,
    needsRecognition: page.failure ? true : page.needsRecognition,
    reason: page.reason,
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

const pageBatches = (from: number, to: number, size: number): number[][] => {
  const batches: number[][] = [];
  for (let start = from; start <= to; start += size) {
    const end = Math.min(to, start + size - 1);
    batches.push(
      Array.from({ length: end - start + 1 }, (_, offset) => start + offset),
    );
  }
  return batches;
};

/**
 * The visible text of the current version's permitted rendition, for the
 * caller's user. Answers `{ ok: true, text }` with one status per document;
 * `ok: false` for an invalid caller or input, a document over the limits, a
 * timeout, a storage or engine fault, or a document that changed while it was
 * read (409 `VERSION_CHANGED`).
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
  const provider: PageTextProvider =
    deps.provider ?? documentProcessingProvider;
  const deadline = createOperationDeadline(
    deps.timeoutMs ?? PAGE_TEXT_OPERATION_TIMEOUT_MS,
  );

  const resolved = await resolvePermittedRendition(caller, documentId, deps);
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return status(resolved.lookup.status);
  }
  const rendition = resolved.lookup.rendition;

  // Checked before the download so an engine without the operation costs
  // no storage read.
  if (!provider.capabilities.has("page_text")) {
    return status("engine_unsupported");
  }

  const downloaded = await downloadPermittedRendition(
    rendition,
    { deadline, operation: "page_text" },
    deps,
  );
  if (!downloaded.ok) return downloaded;
  const bytes = downloaded.bytes;

  const remaining = () => remainingOperationTimeMs(deadline);
  if (remaining() <= 0) return timedOut();
  const counted = await provider.pageCount(bytes, remaining());
  if (!counted.ok) {
    const outcome = classifyPageEngineFailure(counted, "page_text");
    return outcome.kind === "status" ? status(outcome.status) : outcome.failure;
  }
  const pageCount = counted.pageCount;
  if (pageCount <= 0) return status("unsupported_format");

  const from = range?.from ?? 0;
  const to = range?.to ?? pageCount - 1;
  if (from >= pageCount || to >= pageCount) {
    return serviceInvalidInput(
      `The page range is outside the document (pages 0 to ${pageCount - 1}).`,
    );
  }

  // Work list of page batches, in page order. A batch that is over an engine
  // limit or crashes the engine is split in half; a single page that does is
  // reported as too complex.
  const pending = pageBatches(from, to, PAGE_TEXT_PAGES_PER_ENGINE_CALL);
  const pages: DocumentPageText[] = [];
  let tooComplex = 0;
  let crashes = 0;
  while (pending.length > 0) {
    const pageIndexes = pending.shift() as number[];
    if (remaining() <= 0) return timedOut();
    const result = await provider.pageText(bytes, {
      pageIndexes,
      timeoutMs: remaining(),
    });
    if (!result.ok) {
      const outcome = classifyPageEngineFailure(result, "page_text");
      if (outcome.kind === "status") return status(outcome.status);
      const problem = pageBatchProblem(result);
      if (!problem) return outcome.failure;
      if (problem === "crash") {
        crashes += 1;
        if (crashes > MAX_ENGINE_CRASHES_PER_READ) return outcome.failure;
      }
      if (pageIndexes.length > 1) {
        const half = Math.ceil(pageIndexes.length / 2);
        pending.unshift(pageIndexes.slice(0, half), pageIndexes.slice(half));
        continue;
      }
      tooComplex += 1;
      if (tooComplex > MAX_TOO_COMPLEX_PAGES) return outcome.failure;
      pages.push(tooComplexPage(pageIndexes[0]));
      continue;
    }
    const byIndex = new Map(result.pages.map((page) => [page.pageIndex, page]));
    for (const pageIndex of pageIndexes) {
      const page = byIndex.get(pageIndex);
      if (!page) {
        return serviceFailure(
          502,
          "ENGINE_FAILED",
          "The document processor returned an invalid result.",
        );
      }
      pages.push(toPageText(page));
    }
  }

  // Before answering: the caller still has access and the file read is still
  // the document's current one.
  const recheck = await recheckPermittedRendition(caller, rendition, deps);
  if (!recheck.ok) return recheck;
  if (recheck.recheck.kind === "unavailable") {
    return status(recheck.recheck.status);
  }
  if (recheck.recheck.kind === "changed") {
    return serviceConflict(
      "The document changed while it was being read. Please try again.",
      "VERSION_CHANGED",
    );
  }

  return serviceOk({
    text: {
      status: pages.some((page) => page.needsRecognition)
        ? "image_only_pages"
        : "ok",
      versionRef: rendition.versionRef,
      rendition: rendition.rendition,
      pageCount,
      pages,
    },
  });
};
