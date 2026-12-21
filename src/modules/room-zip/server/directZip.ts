import "server-only";

import { NextResponse } from "next/server";
import { BACKGROUND_ZIP_MAX_FILES } from "@/lib/constants";
import { getPublicMessages } from "@/modules/public-links/i18n";
import { backgroundZipAvailability } from "@/modules/room-zip/server/access";
import {
  DIRECT_ZIP_TOO_LARGE_CODE,
  type BackgroundZipAvailability,
} from "@/modules/room-zip/types";

/**
 * The direct ZIP routes' answer for a selection over 100 files or 500 MiB:
 * the same 413 and `error` as before, plus `code` and whether the selection
 * can be prepared as one background ZIP instead (`backgroundZip`).
 */
export const directZipTooLargeResponse = (
  error: string,
  link?: {
    apply_watermark: boolean | null;
    dynamic_watermark_ip?: boolean | null;
  } | null,
): NextResponse =>
  NextResponse.json(
    {
      error,
      code: DIRECT_ZIP_TOO_LARGE_CODE,
      backgroundZip: backgroundZipAvailability(link),
    },
    { status: 413 },
  );

/**
 * The same 413 for a selection over the background ZIP's file ceiling
 * (20,000 files): no background ZIP either, with the background request's
 * "too many files" sentence and ceiling, so the viewer is told why.
 */
export const directZipTooManyFilesResponse = (): NextResponse =>
  NextResponse.json(
    {
      error: getPublicMessages("en").roomZip.tooManyFiles(
        BACKGROUND_ZIP_MAX_FILES,
      ),
      code: DIRECT_ZIP_TOO_LARGE_CODE,
      backgroundZip: "too_many_files" satisfies BackgroundZipAvailability,
      maxFiles: BACKGROUND_ZIP_MAX_FILES,
    },
    { status: 413 },
  );
