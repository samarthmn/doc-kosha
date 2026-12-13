import { PROVIDER_ERROR_CODES } from "@dockosha/provider-interface";

/**
 * DK-17 decision 22: what a public viewer is offered when a file can't be
 * shown. `offer_download` shows V2 and the original; `contact_sender` shows
 * V1, which neither mentions nor offers a download.
 */
export type PreviewFallback = "offer_download" | "contact_sender";

/**
 * Only a link that allows downloads and needs no watermark offers the
 * original. Every other link asks the viewer to contact the sender, so a
 * no-download link never offers a download and a watermark link never
 * releases the unmarked original. A setting that is not a plain `true` or
 * `false` fails closed.
 */
export const previewFallbackFor = (input: {
  downloadAllowed: boolean;
  watermarkRequired: boolean;
}): PreviewFallback =>
  input.downloadAllowed === true && input.watermarkRequired === false
    ? "offer_download"
    : "contact_sender";

/** What pdf.js and the public file route said about a file that didn't load. */
export type PreviewLoadFailure = {
  /** The pdf.js error name, such as `InvalidPDFException` for unreadable bytes. */
  name?: string;
  status?: number;
  /** The file route's `X-DocKosha-Error-Code`. */
  code?: string;
  retryable?: boolean;
};

// Engine errors that a retry will not fix reach the viewer with these
// statuses (src/server/engineErrors.ts).
const FINAL_HTTP_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);
const ENGINE_ERROR_CODES: ReadonlySet<string> = new Set(PROVIDER_ERROR_CODES);

/**
 * True when asking for the file again will not show it: the bytes are not a
 * readable PDF, or the engine said it cannot process the file. Session,
 * missing-file, processing, busy and retryable failures keep their own
 * screens with a retry.
 */
export const isFinalPreviewFailure = (failure: PreviewLoadFailure): boolean => {
  if (failure.name === "InvalidPDFException") return true;
  if (failure.retryable === true) return false;
  if (failure.code === "CONVERSION_FAILED") return true;
  if (
    typeof failure.code === "string" &&
    ENGINE_ERROR_CODES.has(failure.code)
  ) {
    return true;
  }
  return (
    typeof failure.status === "number" &&
    FINAL_HTTP_STATUSES.has(failure.status)
  );
};
