import "server-only";

import { NextResponse } from "next/server";
import { backgroundZipAvailability } from "@/modules/room-zip/server/access";
import { DIRECT_ZIP_TOO_LARGE_CODE } from "@/modules/room-zip/types";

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
