import {
  PROVIDER_ERROR_CODES,
  type ProviderErrorCode,
} from "@dockosha/provider-interface";
import { isActiveConvertibleExtension } from "@/lib/fileTypes";

/** O7 for the owner: why a preview failed and what to do next (English). */
export type ConversionFailureDescription = {
  readonly reason: string;
  readonly nextStep: string;
};

const describe = (
  reason: string,
  nextStep: string,
): ConversionFailureDescription => Object.freeze({ reason, nextStep });

const ENGINE_PROBLEM = describe(
  "The preview engine had a problem.",
  "Try again later. If it keeps failing, upload a PDF.",
);

// The spec's failure-reason table (DK-17). One plain reason and one next step
// per engine error code; the raw code is never shown.
const REASONS: Readonly<
  Record<ProviderErrorCode, ConversionFailureDescription>
> = Object.freeze({
  invalid_input: describe(
    "The file looks damaged, or isn't the type its name says.",
    "Open it on your computer, save it again and upload the new copy.",
  ),
  unsupported_format: describe(
    "DocKosha can't preview this file type.",
    "Upload it as a PDF.",
  ),
  unsupported_feature: describe(
    "The file uses something DocKosha can't draw yet.",
    "Save it as a PDF and upload that.",
  ),
  missing_glyph: describe(
    "The file uses characters no available font can show.",
    "Embed the fonts when you save it, or upload a PDF.",
  ),
  missing_asset: describe(
    "Part of the file, such as a picture, is missing.",
    "Save it again with everything included, or upload a PDF.",
  ),
  password_protected: describe(
    "The file is password-protected.",
    "Remove the password and upload it again.",
  ),
  malformed_container: describe(
    "The file is damaged.",
    "Save it again from the app that made it and upload the new copy.",
  ),
  resource_limit: describe(
    "The file is too large or complex to preview.",
    "Make it smaller or split it, then upload it again.",
  ),
  invalid_output: describe(
    "The preview came out wrong, so it isn't shown.",
    "Try again. If it fails again, upload a PDF.",
  ),
  internal_error: ENGINE_PROBLEM,
  deadline_exceeded: describe(
    "The preview took too long.",
    "Try again. A very large file may need splitting.",
  ),
  queue_busy: describe(
    "The preview service was busy.",
    "Try again in a few minutes.",
  ),
  worker_boot_failed: ENGINE_PROBLEM,
  engine_unavailable: ENGINE_PROBLEM,
  trap: ENGINE_PROBLEM,
  protocol_error: ENGINE_PROBLEM,
});

// Q24: next to the free way out (upload a PDF), a Free workspace is told
// that a paid plan converts Office files.
const FREE_WORKSPACE_OFFICE_FILE = describe(
  "Free workspaces can't convert Office files.",
  "Upload a PDF, or move to a paid plan to convert Office files.",
);

const KNOWN_CODES: ReadonlySet<string> = new Set(PROVIDER_ERROR_CODES);

/**
 * Engine codes that can clear on their own: busy, too slow, engine down. Same
 * set as the engine's retryable codes (`RETRYABLE_CODES` in
 * `src/server/engineErrors.ts`). With background jobs on, such a failure is
 * retried automatically and the document stays converting; it is shown as
 * failed only once the retries have run out.
 */
const TRANSIENT_CONVERSION_FAILURE_CODES = [
  "deadline_exceeded",
  "queue_busy",
  "worker_boot_failed",
  "engine_unavailable",
  "trap",
] as const satisfies readonly ProviderErrorCode[];

const TRANSIENT_CODES: ReadonlySet<string> = new Set(
  TRANSIENT_CONVERSION_FAILURE_CODES,
);

export const isTransientConversionFailureCode = (
  code: string | null | undefined,
): boolean => typeof code === "string" && TRANSIENT_CODES.has(code);

/** Added to the reason of a failed preview whose code is transient. */
const AUTOMATIC_RETRIES_ENDED = "Automatic retries have ended.";

const isProviderErrorCode = (code: string): code is ProviderErrorCode =>
  KNOWN_CODES.has(code);

const normalizeExtension = (fileExtension: string): string =>
  fileExtension.trim().replace(/^\./, "").toLowerCase();

/**
 * The reason and next step for a stored engine error code. An unknown or
 * missing code reads as an engine problem. A Free workspace's file that the
 * Free plan's conversion rule stops (`unsupported_feature` on a file the
 * processing runner would convert) gets the paid-plan text; nothing else
 * mentions a plan. A transient code's reason also says that automatic
 * retries have ended: such a document is shown failed only after them.
 */
export const describeConversionFailure = (input: {
  code: string | null;
  fileExtension: string;
  workspaceIsFree: boolean;
}): ConversionFailureDescription => {
  const code =
    typeof input.code === "string" && isProviderErrorCode(input.code)
      ? input.code
      : "internal_error";
  if (
    code === "unsupported_feature" &&
    input.workspaceIsFree === true &&
    isActiveConvertibleExtension(normalizeExtension(input.fileExtension ?? ""))
  ) {
    return FREE_WORKSPACE_OFFICE_FILE;
  }
  const description = REASONS[code];
  return isTransientConversionFailureCode(code)
    ? describe(
        `${description.reason} ${AUTOMATIC_RETRIES_ENDED}`,
        description.nextStep,
      )
    : description;
};

/** O7 for a document, or null when its preview has not failed. */
export const describeFailedPreview = (input: {
  conversionStatus: string | null | undefined;
  code: string | null | undefined;
  fileExtension: string | null | undefined;
  workspaceIsFree: boolean;
}): ConversionFailureDescription | null =>
  input.conversionStatus === "failed"
    ? describeConversionFailure({
        code: input.code ?? null,
        fileExtension: input.fileExtension ?? "",
        workspaceIsFree: input.workspaceIsFree,
      })
    : null;
