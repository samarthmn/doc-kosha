import {
  describeFailedPreview,
  type ConversionFailureDescription,
} from "@/lib/conversionFailure";
import {
  isCompletedConversionEligibleExtension,
  isPdfExtension,
} from "@/lib/fileTypes";

// The file a redaction is made from, shared by the redaction studio and the
// routes it calls. Regions are positions on the pages of one exact file, so
// the studio names the file it opened, and the server redacts and replaces
// only while that file is still the document's current one.

type RedactionRefusal = {
  status: number;
  code: string;
  error: string;
};

/** The document has another current file than the one that was marked. */
export const REDACTION_SOURCE_CHANGED: RedactionRefusal = Object.freeze({
  status: 409,
  code: "VERSION_CHANGED",
  error:
    "This document changed after you opened it, so nothing was saved. Reload the page and mark the redactions again.",
});

/** The request does not name the file that was marked (an older page). */
export const REDACTION_SOURCE_REQUIRED: RedactionRefusal = Object.freeze({
  status: 409,
  code: "REDACTION_SOURCE_REQUIRED",
  error:
    "This page is out of date, so nothing was saved. Reload the page and mark the redactions again.",
});

/** A refusal that only opening the document again can clear. */
export const needsRedactionReload = (code: string | null): boolean =>
  code === REDACTION_SOURCE_CHANGED.code ||
  code === REDACTION_SOURCE_REQUIRED.code;

/** True while the opened file is still the one the document would redact. */
export const isRedactionSourceCurrent = (
  document: {
    file_type: string | null;
    storage_path: string | null;
    converted_storage_path: string | null;
  },
  opened: { storagePath: string; convertedStoragePath: string | null },
): boolean =>
  document.storage_path === opened.storagePath &&
  // A PDF is redacted itself; any other file through its converted PDF, and
  // each conversion writes a new one.
  (isPdfExtension((document.file_type ?? "").toLowerCase()) ||
    document.converted_storage_path === opened.convertedStoragePath);

const REDACTION_PREVIEW_FAILED =
  "The preview of this file failed, so it can't be redacted.";

type RedactionReadiness =
  | { ready: true }
  | {
      ready: false;
      /** Why the document can't be redacted now. */
      reason: string;
      /** Set when the preview failed: what went wrong and what to do next. */
      previewFailure: ConversionFailureDescription | null;
    };

/** Whether the document has a PDF to redact, and the reason when it hasn't. */
export const getRedactionReadiness = (
  document: {
    file_type: string | null;
    converted_storage_path: string | null;
    conversion_status?: string | null;
    conversion_fallback_reason?: string | null;
  },
  options: { workspaceIsFree: boolean } = { workspaceIsFree: false },
): RedactionReadiness => {
  const extension = (document.file_type ?? "").toLowerCase();
  const notReady = (
    reason: string,
    previewFailure: ConversionFailureDescription | null = null,
  ): RedactionReadiness => ({ ready: false, reason, previewFailure });

  if (isPdfExtension(extension)) return { ready: true };
  if (!isCompletedConversionEligibleExtension(extension)) {
    return notReady(
      "Redaction is currently available only for PDF and convertible document formats.",
    );
  }
  const previewFailure = describeFailedPreview({
    conversionStatus: document.conversion_status,
    code: document.conversion_fallback_reason,
    fileExtension: extension,
    workspaceIsFree: options.workspaceIsFree,
  });
  if (previewFailure) return notReady(REDACTION_PREVIEW_FAILED, previewFailure);
  if (
    document.conversion_status !== "completed" ||
    !document.converted_storage_path?.trim()
  ) {
    return notReady(
      "This file is still processing. Redaction is available after PDF conversion is complete.",
    );
  }
  return { ready: true };
};

/**
 * The reason in a failed answer. The app's own refusals carry it in `error`,
 * the document engine's in `message` (src/server/engineErrors.ts).
 */
export const readRedactionFailure = async (
  response: Response,
  fallback: string,
): Promise<{ message: string; code: string | null }> => {
  const payload = (await response.json().catch(() => null)) as {
    error?: unknown;
    message?: unknown;
    code?: unknown;
  } | null;
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value : null;
  return {
    message: text(payload?.error) ?? text(payload?.message) ?? fallback,
    code: text(payload?.code),
  };
};
