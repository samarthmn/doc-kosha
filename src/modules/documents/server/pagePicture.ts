import "server-only";

import type {
  DocumentProcessingProvider,
  PageImages as EnginePageImages,
} from "@dockosha/provider-interface";
import { z } from "zod";

import { documentProcessingProvider } from "@/server/documentProcessing/provider";
import { engineFailureSchema } from "@/server/engineErrors";
import {
  createOperationDeadline,
  createOperationDeadlineSignal,
  remainingOperationTimeMs,
} from "@/server/operationDeadline";
import {
  drawPage,
  type DrawRefusal,
  type DrawnPage,
} from "@/server/pagePicture/drawPage";
import {
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  DEFAULT_PAGE_IMAGE_LIMITS,
  PAGE_IMAGES_OPERATION_TIMEOUT_MS,
} from "@/modules/documents/server/pageImages";
import {
  classifyPageEngineFailure,
  downloadPermittedRendition,
  recheckPermittedRendition,
  resolvePermittedRendition,
  type PermittedRenditionDeps,
} from "@/modules/documents/server/permittedRendition";
import {
  isVersionRef,
  type VersionRef,
} from "@/modules/documents/server/versionRef";

// A picture of a whole page, as a reader sees it, for pages without text of
// their own (scans, text drawn as shapes). Where `getPageImage` returns a
// picture that is inside the page, this draws the page, with everything that
// covers a part of it.
//
// Reads the same permitted rendition as page text and page images
// (permittedRendition.ts). The viewer library that draws the page does not
// report a broken scan: it returns a white, black or half page. So the engine
// checks every picture of the page first, and a page it refuses is not drawn.
//
// Nothing calls this yet.

export type PagePictureAnswer =
  | {
      status: "ok";
      contentType: "image/jpeg";
      /** At most 3 MiB. */
      bytes: Uint8Array;
      versionRef: VersionRef;
      pageIndex: number;
    }
  | {
      /** No complete picture of this page can be made. */
      status: "refused";
      reason: DrawRefusal;
    }
  | {
      status:
        | "not_accessible"
        | "stale_version"
        | "engine_unsupported"
        | "unsupported_format"
        | "not_converted";
    };

type PagePictureProvider = Pick<DocumentProcessingProvider, "capabilities"> & {
  pageImages: NonNullable<DocumentProcessingProvider["pageImages"]>;
};

type PagePictureDeps = PermittedRenditionDeps & {
  provider?: PagePictureProvider;
  draw?: typeof drawPage;
  timeoutMs?: number;
};

const inputSchema = z
  .object({
    pageIndex: z.number().int().min(0).max(1_000_000),
    versionRef: z
      .string()
      .refine(isVersionRef, "Expected a version reference")
      .optional(),
  })
  .strict();

const answered = (
  picture: PagePictureAnswer,
): ServiceResult<{ picture: PagePictureAnswer }> => serviceOk({ picture });

const timedOut = () =>
  serviceFailure(
    504,
    "TIMEOUT",
    "Reading the document took too long. Please try again.",
  );

type EngineVerdict = "draw" | "engine_unsupported" | DrawRefusal;

/**
 * What the engine says about drawing the page. A page it cannot follow
 * (`unsupported`, `visibility_unclear`) is still drawn: the picture shows what
 * a reader sees. An engine that does not check pictures leaves the fields out.
 */
const engineVerdict = (page: EnginePageImages): EngineVerdict => {
  if (
    page.reason === undefined ||
    page.images.some((image) => image.drawRefusal === undefined)
  ) {
    return "engine_unsupported";
  }
  if (page.reason === "damaged" || page.reason === "too_complex") {
    return page.reason;
  }
  return (
    page.images.find((image) => image.drawRefusal !== null)?.drawRefusal ??
    "draw"
  );
};

/**
 * One page of the document drawn as a JPEG, for the caller's user. Access is
 * checked on every call, before and after the work. With `versionRef`, a
 * document whose current version is another one answers `stale_version`. Every
 * answer but `ok` carries no bytes.
 */
export const getPagePicture = async (
  caller: ServiceCaller,
  documentId: string,
  pageIndex: number,
  options: { versionRef?: VersionRef } = {},
  deps: PagePictureDeps = {},
): Promise<ServiceResult<{ picture: PagePictureAnswer }>> => {
  const parsedInput = inputSchema.safeParse({
    pageIndex,
    ...(options.versionRef !== undefined
      ? { versionRef: options.versionRef }
      : {}),
  });
  if (!parsedInput.success) {
    return serviceInvalidInput("The page picture request is not valid.");
  }
  const input = parsedInput.data;
  const provider: PagePictureProvider =
    deps.provider ?? documentProcessingProvider;
  const deadline = createOperationDeadline(
    deps.timeoutMs ?? PAGE_IMAGES_OPERATION_TIMEOUT_MS,
  );
  const remaining = () => remainingOperationTimeMs(deadline);

  const resolved = await resolvePermittedRendition(caller, documentId, deps);
  if (!resolved.ok) return resolved;
  if (resolved.lookup.kind === "unavailable") {
    return answered({ status: resolved.lookup.status });
  }
  const rendition = resolved.lookup.rendition;
  if (input.versionRef && input.versionRef !== rendition.versionRef) {
    return answered({ status: "stale_version" });
  }
  if (!provider.capabilities.has("page_images")) {
    return answered({ status: "engine_unsupported" });
  }

  const downloaded = await downloadPermittedRendition(
    rendition,
    { deadline, operation: "page_images" },
    deps,
  );
  if (!downloaded.ok) return downloaded;

  if (remaining() <= 0) return timedOut();
  const checked = await provider.pageImages(downloaded.bytes, {
    pageIndexes: [input.pageIndex],
    ...DEFAULT_PAGE_IMAGE_LIMITS,
    timeoutMs: remaining(),
  });

  let verdict: EngineVerdict;
  if (checked.ok) {
    const page = checked.pages.find(
      (candidate) => candidate.pageIndex === input.pageIndex,
    );
    if (!page) {
      return serviceFailure(
        502,
        "ENGINE_FAILED",
        "The document processor returned an invalid result.",
      );
    }
    verdict = engineVerdict(page);
  } else {
    const failure = engineFailureSchema.safeParse(checked);
    const code = failure.success ? failure.data.code : null;
    if (code === "invalid_input") {
      return serviceFailure(
        404,
        "PAGE_NOT_FOUND",
        "The document has no page at this index.",
      );
    }
    if (code === "resource_limit") {
      // Only this page was asked for, so the limit is the page's answer.
      verdict = "too_complex";
    } else {
      const outcome = classifyPageEngineFailure(checked, "page_images");
      if (outcome.kind === "failure") return outcome.failure;
      return answered({ status: outcome.status });
    }
  }

  let answer: PagePictureAnswer;
  if (verdict === "engine_unsupported") {
    answer = { status: "engine_unsupported" };
  } else if (verdict !== "draw") {
    answer = { status: "refused", reason: verdict };
  } else {
    const { signal, dispose } = createOperationDeadlineSignal(deadline, {
      operation: "page_images",
      format: "pdf",
    });
    let drawn: DrawnPage;
    try {
      drawn = await (deps.draw ?? drawPage)(
        downloaded.bytes,
        input.pageIndex,
        signal,
      );
    } finally {
      dispose();
    }
    if (drawn.status === "timed_out") return timedOut();
    if (drawn.status === "failed") {
      return serviceFailure(
        500,
        "DRAWING_FAILED",
        "The page could not be drawn. Please try again.",
      );
    }
    answer =
      drawn.status === "refused"
        ? { status: "refused", reason: drawn.reason }
        : {
            status: "ok",
            contentType: "image/jpeg",
            bytes: drawn.jpeg,
            versionRef: rendition.versionRef,
            pageIndex: input.pageIndex,
          };
  }

  // Checked again before any bytes leave: access, and that the file read is
  // still the document's current version.
  const recheck = await recheckPermittedRendition(caller, rendition, deps);
  if (!recheck.ok) return recheck;
  if (recheck.recheck.kind === "unavailable") {
    return answered({ status: recheck.recheck.status });
  }
  if (recheck.recheck.kind === "changed") {
    return answered({ status: "stale_version" });
  }
  return answered(answer);
};
