import "server-only";

import type {
  DocumentProcessingProvider,
  MapPageRegionInput,
  PageImageInfo as EnginePageImageInfo,
  PageImages as EnginePageImages,
  PageReadReason,
  PercentRegion,
  PixelRegion,
  PointRegion,
} from "@dockosha/provider-interface";
import { z } from "zod";

import { documentProcessingProvider } from "@/server/documentProcessing/provider";
import { engineFailureSchema } from "@/server/engineErrors";
import {
  createOperationDeadline,
  remainingOperationTimeMs,
} from "@/server/operationDeadline";
import {
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  serviceServerError,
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
import type { PageRotation } from "@/modules/documents/server/pageText";
import {
  isVersionRef,
  type VersionRef,
} from "@/modules/documents/server/versionRef";

// Page images for future recognition (Pre-AI item 17). OCR itself is not
// part of this sprint.
//
// Reads the same permitted rendition as page text (permittedRendition.ts).
// The engine has no rasterizer, so a page is described by the images
// embedded in it: pixel size, placement on the page, page size and rotation.
// A page that needs recognition (no visible text, but it draws something or
// could not be read) and has no usable image, for example text drawn as
// outlines, says `imageAvailable: false`: it never looks blank or finished.
// Each page that needs recognition carries the same `reason` as in page text.
//
// The manifest carries no bytes. `getPageImage` returns one image at a time,
// checking access (and, when given, the version reference) on every call.
// Images over the pixel or byte limit answer `too_large`, images the engine
// cannot decode (JBIG2, JPEG 2000, CCITT, LZW, some colour spaces) and images
// a reader does not see in full, or not for certain, answer `unreadable`;
// neither carries bytes. No answer carries a storage path or URL.

export const PAGE_IMAGES_OPERATION_TIMEOUT_MS = 90_000;

/** Engine defaults; a host may lower or raise them up to the ceilings. */
export const DEFAULT_PAGE_IMAGE_LIMITS = {
  /** Most pixels (width × height) of one image. */
  maxPixels: 50_000_000,
  /** Most bytes of one returned image. */
  maxImageBytes: 32 * 1024 * 1024,
} as const;

/** The engine refuses limits above these. */
export const PAGE_IMAGE_LIMIT_CEILINGS = {
  maxPixels: 100_000_000,
  maxImageBytes: 64 * 1024 * 1024,
} as const;

export type PageImageLimits = { maxPixels: number; maxImageBytes: number };

/** Pages per manifest call; halved when a call lists over 1,000 images. */
const MANIFEST_PAGES_PER_ENGINE_CALL = 200;
/** Single pages refused for size before the whole manifest gives up. */
const MAX_OVERSIZED_PAGES = 64;

export type PageImageStatus = "ok" | "too_large" | "unreadable";

export type DocumentPageImageInfo = {
  /** Zero-based within the page, as `getPageImage` expects it. */
  imageIndex: number;
  status: PageImageStatus;
  /**
   * Machine reason for `too_large` or `unreadable` (`jbig2`, `pixel_limit`,
   * `partly_hidden`, `visibility_unclear`).
   */
  reason: string | null;
  /** Null when the image's size could not be read. */
  pixelWidth: number | null;
  pixelHeight: number | null;
  /** Where the image sits, in percent of the displayed page (may leave 0..100). */
  placement: PercentRegion;
  /** Where the image sits in PDF points, bottom-left origin. */
  points: PointRegion;
  /** Image space (unit square) to PDF points, for region mapping. */
  matrix: [number, number, number, number, number, number];
  /** JPEG is passed through; other formats are served as PNG. */
  format: "jpeg" | "png" | null;
  /** Masks and soft masks are not applied to returned bytes. */
  hasMask: boolean;
};

export type DocumentPageImagesPage = {
  pageIndex: number;
  /** Page box in PDF points, before rotation; 0 when it could not be read. */
  width: number;
  height: number;
  rotation: PageRotation;
  /** Page box origin and size, for region mapping; null when unreadable. */
  box: { left: number; bottom: number; width: number; height: number } | null;
  hasVisibleText: boolean;
  /** No visible text, but something is drawn, or the page could not be read. */
  needsRecognition: boolean;
  /** Why the page has no usable text; set exactly when `needsRecognition` is. */
  reason: PageReadReason | null;
  /** A comment or form field a reader can see has text. */
  hasCommentText: boolean;
  /** At least one image can be returned. False on outlined text, for example. */
  imageAvailable: boolean;
  /** Draws nothing visible. */
  empty: boolean;
  /** Why the page could not be read; null when it was read. */
  failure: "unsupported" | "too_large" | "unreadable" | null;
  /** Also listed on a `visibility_unclear` page; each has its own status. */
  images: DocumentPageImageInfo[];
  /** Images drawn hidden, transparent, clipped away or off the page. */
  leftOutImages: number;
};

export type PageImageManifest =
  | {
      status: "ok";
      versionRef: VersionRef;
      rendition: DocumentRendition;
      pageCount: number;
      /** Zero-based pages that need recognition, in order. */
      recognitionPages: number[];
      pages: DocumentPageImagesPage[];
    }
  | {
      status:
        | "unsupported_format"
        | "not_converted"
        | "engine_unsupported"
        | "not_accessible";
    };

export type PageImageAnswer =
  | {
      status: "ok";
      contentType: "image/jpeg" | "image/png";
      bytes: Uint8Array;
      pixelWidth: number;
      pixelHeight: number;
      versionRef: VersionRef;
      pageIndex: number;
      imageIndex: number;
      placement: PercentRegion;
    }
  | {
      status:
        | "too_large"
        | "unreadable"
        | "not_accessible"
        | "stale_version"
        | "engine_unsupported"
        | "unsupported_format"
        | "not_converted";
    };

type PageImagesProvider = Pick<
  DocumentProcessingProvider,
  "capabilities" | "pageCount"
> & {
  pageImages: NonNullable<DocumentProcessingProvider["pageImages"]>;
  pageImage: NonNullable<DocumentProcessingProvider["pageImage"]>;
  mapPageRegion: NonNullable<DocumentProcessingProvider["mapPageRegion"]>;
};

export type PageImagesDeps = PermittedRenditionDeps & {
  provider?: PageImagesProvider;
  limits?: Partial<PageImageLimits>;
  timeoutMs?: number;
};

const limitValue = (
  value: number | undefined,
  fallback: number,
  ceiling: number,
): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? Math.min(value, ceiling)
    : fallback;

/** The limits to use: given values within the engine's ceilings, else defaults. */
export const resolvePageImageLimits = (
  limits: Partial<PageImageLimits> = {},
): PageImageLimits => ({
  maxPixels: limitValue(
    limits.maxPixels,
    DEFAULT_PAGE_IMAGE_LIMITS.maxPixels,
    PAGE_IMAGE_LIMIT_CEILINGS.maxPixels,
  ),
  maxImageBytes: limitValue(
    limits.maxImageBytes,
    DEFAULT_PAGE_IMAGE_LIMITS.maxImageBytes,
    PAGE_IMAGE_LIMIT_CEILINGS.maxImageBytes,
  ),
});

const timedOut = () =>
  serviceFailure(
    504,
    "TIMEOUT",
    "Reading the document took too long. Please try again.",
  );

const invalidEngineResult = () =>
  serviceFailure(
    502,
    "ENGINE_FAILED",
    "The document processor returned an invalid result.",
  );

const toImageInfo = (image: EnginePageImageInfo): DocumentPageImageInfo => ({
  imageIndex: image.imageIndex,
  status: image.status,
  reason: image.reason,
  pixelWidth: image.pixelWidth > 0 ? image.pixelWidth : null,
  pixelHeight: image.pixelHeight > 0 ? image.pixelHeight : null,
  placement: { ...image.percent },
  points: { ...image.points },
  matrix: [...image.matrix],
  format: image.status === "ok" ? image.format : null,
  hasMask: image.hasMask,
});

const toManifestPage = (page: EnginePageImages): DocumentPageImagesPage => {
  // Empty on a page the engine could not walk. A `visibility_unclear` page
  // keeps its images: the engine judges for each one what a reader sees of it.
  const images = page.images.map(toImageInfo);
  const imageAvailable = images.some((image) => image.status === "ok");
  const needsRecognition = page.failure ? true : page.needsRecognition;
  return {
    pageIndex: page.pageIndex,
    width: page.page?.box.width ?? 0,
    height: page.page?.box.height ?? 0,
    rotation: page.page?.rotation ?? 0,
    box: page.page ? { ...page.page.box } : null,
    hasVisibleText: page.failure ? false : page.hasVisibleText,
    needsRecognition,
    reason: page.reason,
    hasCommentText: page.hasCommentText,
    // Only an image that can be returned counts; the engine's own flag is
    // the same rule, recomputed so the two can never disagree.
    imageAvailable,
    empty: page.failure ? false : page.empty,
    failure: page.failure?.kind ?? null,
    images,
    leftOutImages: page.leftOutImages,
  };
};

/**
 * A page refused on its own: it is over an engine limit (such as 1,000 images
 * on one page) or crashes the engine.
 */
const oversizedPage = (pageIndex: number): DocumentPageImagesPage => ({
  pageIndex,
  width: 0,
  height: 0,
  rotation: 0,
  box: null,
  hasVisibleText: false,
  needsRecognition: true,
  reason: "too_complex",
  hasCommentText: false,
  imageAvailable: false,
  empty: false,
  failure: "too_large",
  images: [],
  leftOutImages: 0,
});

const isInvalidInput = (result: unknown): boolean => {
  const parsed = engineFailureSchema.safeParse(result);
  return parsed.success && parsed.data.code === "invalid_input";
};

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, offset) => from + offset);

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

const manifestStatus = (
  value: Exclude<PageImageManifest["status"], "ok">,
): ServiceResult<{ manifest: PageImageManifest }> =>
  serviceOk({ manifest: { status: value } });

/**
 * The page images manifest of the current version's permitted rendition:
 * every page with its size, rotation, whether it needs recognition and
 * whether an image is available, and each embedded image without bytes.
 */
export const getPageImageManifest = async (
  caller: ServiceCaller,
  documentId: string,
  deps: PageImagesDeps = {},
): Promise<ServiceResult<{ manifest: PageImageManifest }>> => {
  const provider: PageImagesProvider =
    deps.provider ?? documentProcessingProvider;
  const limits = resolvePageImageLimits(deps.limits);
  const deadline = createOperationDeadline(
    deps.timeoutMs ?? PAGE_IMAGES_OPERATION_TIMEOUT_MS,
  );
  const remaining = () => remainingOperationTimeMs(deadline);

  const resolved = await resolvePermittedRendition(caller, documentId, deps);
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return manifestStatus(resolved.lookup.status);
  }
  const rendition = resolved.lookup.rendition;
  if (!provider.capabilities.has("page_images")) {
    return manifestStatus("engine_unsupported");
  }

  const downloaded = await downloadPermittedRendition(
    rendition,
    { deadline, operation: "page_images" },
    deps,
  );
  if (!downloaded.ok) return downloaded;
  const bytes = downloaded.bytes;

  if (remaining() <= 0) return timedOut();
  const counted = await provider.pageCount(bytes, remaining());
  if (!counted.ok) {
    const outcome = classifyPageEngineFailure(counted, "page_images");
    return outcome.kind === "status"
      ? manifestStatus(outcome.status)
      : outcome.failure;
  }
  const pageCount = counted.pageCount;
  if (pageCount <= 0) return manifestStatus("unsupported_format");

  // Work list of page batches. A batch that is over the engine's 1,000-image
  // limit or crashes the engine is split in half; a single page that does is
  // reported as too large.
  const pending: number[][] = [];
  for (
    let start = 0;
    start < pageCount;
    start += MANIFEST_PAGES_PER_ENGINE_CALL
  ) {
    pending.push(
      range(
        start,
        Math.min(pageCount, start + MANIFEST_PAGES_PER_ENGINE_CALL) - 1,
      ),
    );
  }
  const byIndex = new Map<number, DocumentPageImagesPage>();
  let oversized = 0;
  let crashes = 0;

  while (pending.length > 0) {
    const pageIndexes = pending.shift() as number[];
    if (remaining() <= 0) return timedOut();
    const result = await provider.pageImages(bytes, {
      pageIndexes,
      maxPixels: limits.maxPixels,
      maxImageBytes: limits.maxImageBytes,
      timeoutMs: remaining(),
    });
    if (!result.ok) {
      const outcome = classifyPageEngineFailure(result, "page_images");
      if (outcome.kind === "status") return manifestStatus(outcome.status);
      const problem = pageBatchProblem(result);
      if (problem) {
        if (problem === "crash") {
          crashes += 1;
          if (crashes > MAX_ENGINE_CRASHES_PER_READ) return outcome.failure;
        }
        if (pageIndexes.length > 1) {
          const half = Math.ceil(pageIndexes.length / 2);
          pending.unshift(pageIndexes.slice(0, half), pageIndexes.slice(half));
          continue;
        }
        oversized += 1;
        if (oversized > MAX_OVERSIZED_PAGES) {
          return serviceFailure(
            413,
            "DOCUMENT_TOO_LARGE",
            "This document exceeds processing limits.",
          );
        }
        byIndex.set(pageIndexes[0], oversizedPage(pageIndexes[0]));
        continue;
      }
      return outcome.failure;
    }
    for (const page of result.pages) {
      if (pageIndexes.includes(page.pageIndex)) {
        byIndex.set(page.pageIndex, toManifestPage(page));
      }
    }
    if (pageIndexes.some((pageIndex) => !byIndex.has(pageIndex))) {
      return invalidEngineResult();
    }
  }

  const pages: DocumentPageImagesPage[] = [];
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const page = byIndex.get(pageIndex);
    if (!page) return invalidEngineResult();
    pages.push(page);
  }

  const recheck = await recheckPermittedRendition(caller, rendition, deps);
  if (!recheck.ok) return recheck;
  if (recheck.recheck.kind === "unavailable") {
    return manifestStatus(recheck.recheck.status);
  }
  if (recheck.recheck.kind === "changed") {
    return serviceFailure(
      409,
      "VERSION_CHANGED",
      "The document changed while it was being read. Please try again.",
    );
  }

  return serviceOk({
    manifest: {
      status: "ok",
      versionRef: rendition.versionRef,
      rendition: rendition.rendition,
      pageCount,
      recognitionPages: pages
        .filter((page) => page.needsRecognition)
        .map((page) => page.pageIndex),
      pages,
    },
  });
};

// ---------------------------------------------------------------------------
// One image
// ---------------------------------------------------------------------------

const imageInputSchema = z
  .object({
    pageIndex: z.number().int().min(0).max(1_000_000),
    imageIndex: z.number().int().min(0).max(1_000_000),
    versionRef: z
      .string()
      .refine(isVersionRef, "Expected a version reference")
      .optional(),
  })
  .strict();

const imageStatus = (
  value: Exclude<PageImageAnswer["status"], "ok">,
): ServiceResult<{ image: PageImageAnswer }> =>
  serviceOk({ image: { status: value } });

/**
 * One embedded image of one page, with its bytes, for the caller's user.
 * Access is checked on every call, before and after the engine reads the
 * file. With `versionRef`, a document whose current version is another one
 * answers `stale_version`. Every answer but `ok` carries no bytes.
 */
export const getPageImage = async (
  caller: ServiceCaller,
  documentId: string,
  pageIndex: number,
  imageIndex: number,
  options: { versionRef?: VersionRef } = {},
  deps: PageImagesDeps = {},
): Promise<ServiceResult<{ image: PageImageAnswer }>> => {
  const parsedInput = imageInputSchema.safeParse({
    pageIndex,
    imageIndex,
    ...(options.versionRef !== undefined
      ? { versionRef: options.versionRef }
      : {}),
  });
  if (!parsedInput.success) {
    return serviceInvalidInput("The page image request is not valid.");
  }
  const input = parsedInput.data;
  const provider: PageImagesProvider =
    deps.provider ?? documentProcessingProvider;
  const limits = resolvePageImageLimits(deps.limits);
  const deadline = createOperationDeadline(
    deps.timeoutMs ?? PAGE_IMAGES_OPERATION_TIMEOUT_MS,
  );
  const remaining = () => remainingOperationTimeMs(deadline);

  const resolved = await resolvePermittedRendition(caller, documentId, deps);
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return imageStatus(resolved.lookup.status);
  }
  const rendition = resolved.lookup.rendition;
  if (input.versionRef && input.versionRef !== rendition.versionRef) {
    return imageStatus("stale_version");
  }
  if (!provider.capabilities.has("page_images")) {
    return imageStatus("engine_unsupported");
  }

  const downloaded = await downloadPermittedRendition(
    rendition,
    { deadline, operation: "page_images" },
    deps,
  );
  if (!downloaded.ok) return downloaded;

  if (remaining() <= 0) return timedOut();
  const result = await provider.pageImage(downloaded.bytes, {
    pageIndex: input.pageIndex,
    imageIndex: input.imageIndex,
    maxPixels: limits.maxPixels,
    maxImageBytes: limits.maxImageBytes,
    timeoutMs: remaining(),
  });

  let answer: PageImageAnswer;
  if (!result.ok) {
    if (isInvalidInput(result)) {
      return serviceFailure(
        404,
        "PAGE_IMAGE_NOT_FOUND",
        "The document has no image at this page and index.",
      );
    }
    const outcome = classifyPageEngineFailure(result, "page_images");
    if (outcome.kind === "failure") {
      // Over the pixel or byte limit for this page is the image's answer.
      if (outcome.failure.code === "DOCUMENT_TOO_LARGE") {
        answer = { status: "too_large" };
      } else {
        return outcome.failure;
      }
    } else {
      // A page the engine cannot read gives this image no bytes.
      answer = {
        status:
          outcome.status === "engine_unsupported"
            ? "engine_unsupported"
            : "unreadable",
      };
    }
  } else if (result.image.status !== "ok") {
    answer = { status: result.image.status };
  } else if (
    !result.bytes ||
    !result.image.mimeType ||
    result.image.pixelWidth <= 0 ||
    result.image.pixelHeight <= 0
  ) {
    answer = { status: "unreadable" };
  } else if (result.bytes.byteLength > limits.maxImageBytes) {
    answer = { status: "too_large" };
  } else {
    answer = {
      status: "ok",
      contentType: result.image.mimeType,
      bytes: new Uint8Array(result.bytes),
      pixelWidth: result.image.pixelWidth,
      pixelHeight: result.image.pixelHeight,
      versionRef: rendition.versionRef,
      pageIndex: result.pageIndex,
      imageIndex: result.image.imageIndex,
      placement: { ...result.image.percent },
    };
  }

  // Checked again before any bytes leave: access, and that the file read is
  // still the document's current version.
  const recheck = await recheckPermittedRendition(caller, rendition, deps);
  if (!recheck.ok) return recheck;
  if (recheck.recheck.kind === "unavailable") {
    return imageStatus(recheck.recheck.status);
  }
  if (recheck.recheck.kind === "changed") return imageStatus("stale_version");
  return serviceOk({ image: answer });
};

// ---------------------------------------------------------------------------
// Region mapping
// ---------------------------------------------------------------------------

const finite = z.number().finite();
const boxSchema = z
  .object({
    left: finite,
    bottom: finite,
    width: finite.positive(),
    height: finite.positive(),
  })
  .strict();
const percentSchema = z
  .object({ left: finite, top: finite, width: finite, height: finite })
  .strict();
const pointsSchema = z
  .object({ left: finite, bottom: finite, width: finite, height: finite })
  .strict();
const pixelsSchema = z
  .object({
    x: z.number().int().min(0),
    y: z.number().int().min(0),
    width: z.number().int().min(0),
    height: z.number().int().min(0),
  })
  .strict();

const mapInputSchema = z
  .object({
    page: z.object({
      box: boxSchema,
      rotation: z.union([
        z.literal(0),
        z.literal(90),
        z.literal(180),
        z.literal(270),
      ]),
    }),
    image: z
      .object({
        matrix: z.tuple([finite, finite, finite, finite, finite, finite]),
        pixelWidth: z.number().int().positive(),
        pixelHeight: z.number().int().positive(),
      })
      .optional(),
  })
  .and(
    z.discriminatedUnion("from", [
      z.object({ from: z.literal("percent"), region: percentSchema }),
      z.object({ from: z.literal("points"), region: pointsSchema }),
      z.object({ from: z.literal("pixels"), region: pixelsSchema }),
    ]),
  );

export type PageRegionMapInput = {
  /** A manifest page (`box` and `rotation`). */
  page: {
    box: { left: number; bottom: number; width: number; height: number };
    rotation: PageRotation;
  };
  /** A manifest image (`matrix`, `pixelWidth`, `pixelHeight`); omit for page-only. */
  image?: {
    matrix: [number, number, number, number, number, number];
    pixelWidth: number;
    pixelHeight: number;
  };
} & (
  | { from: "percent"; region: PercentRegion }
  | { from: "points"; region: PointRegion }
  | { from: "pixels"; region: PixelRegion }
);

export type PageRegionMapAnswer =
  | {
      status: "ok";
      /** Displayed-page percent, top-left origin (the redaction unit). */
      percent: PercentRegion;
      /** PDF points, bottom-left origin. */
      points: PointRegion;
      /** Image pixels, top-left origin; null without an image or on a miss. */
      pixels: PixelRegion | null;
    }
  | { status: "engine_unsupported" };

/**
 * Maps a region between displayed-page percent, PDF points and image pixels
 * for pages rotated 0, 90, 180 or 270 degrees, using a manifest page and
 * image. Reads no document, so it needs no caller.
 */
export const mapPageRegion = async (
  input: PageRegionMapInput,
  deps: Pick<PageImagesDeps, "provider" | "timeoutMs"> = {},
): Promise<ServiceResult<{ region: PageRegionMapAnswer }>> => {
  const parsed = mapInputSchema.safeParse(input);
  if (!parsed.success) {
    return serviceInvalidInput("The region to map is not valid.");
  }
  const provider: PageImagesProvider =
    deps.provider ?? documentProcessingProvider;
  if (!provider.capabilities.has("page_images")) {
    return serviceOk({ region: { status: "engine_unsupported" } });
  }
  const value = parsed.data;
  const request = {
    page: { box: value.page.box, rotation: value.page.rotation },
    ...(value.image ? { image: value.image } : {}),
    timeoutMs: deps.timeoutMs ?? 10_000,
    from: value.from,
    region: value.region,
  } as MapPageRegionInput;
  const result = await provider.mapPageRegion(request);
  if (!result.ok) {
    if (isInvalidInput(result)) {
      return serviceInvalidInput("The region to map is not valid.");
    }
    const outcome = classifyPageEngineFailure(result, "page_images");
    if (outcome.kind === "status" && outcome.status === "engine_unsupported") {
      return serviceOk({ region: { status: "engine_unsupported" } });
    }
    return outcome.kind === "failure"
      ? outcome.failure
      : serviceServerError("The region could not be mapped.");
  }
  return serviceOk({
    region: {
      status: "ok",
      percent: result.percent,
      points: result.points,
      pixels: result.pixels,
    },
  });
};
