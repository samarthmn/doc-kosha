/** Codes a person is asked about before the result is saved. */
export const REDACTION_WARNING_CODES = [
  "over_redaction",
  "covered_text_kept",
  "possible_copy_kept",
] as const;

/**
 * Codes the engine adds for each kind of document data a redaction removed
 * (kind "document", page 0), and for text on a page that no reader sees. They
 * are routine and informational: they never gate the user and are not reported
 * to warning telemetry.
 */
export const INFORMATIONAL_REDACTION_WARNING_CODES = [
  "document_info_removed",
  "xmp_metadata_removed",
  "attachments_removed",
  "bookmarks_removed",
  "named_destinations_removed",
  "page_labels_removed",
  "thumbnails_removed",
  "piece_info_removed",
  "tags_removed",
  "scripts_removed",
  "form_data_removed",
  "hidden_pages_removed",
  "hidden_text_removed",
] as const;

export type RedactionWarningCode = (typeof REDACTION_WARNING_CODES)[number];

const WARNING_DESCRIPTIONS: Readonly<Record<RedactionWarningCode, string>> = {
  over_redaction:
    "Extra content may have been removed: visible text, pictures or drawings may be gone beyond the marked areas.",
  covered_text_kept:
    "A black area covers text that was not removed. That text can still be searched and copied in the redacted file. To remove it, mark it as well.",
  possible_copy_kept:
    "A link, form field, note or picture that stays may repeat what you removed. Check the document and mark it as well if it does.",
};

/** What the engine's warnings mean for the person who saves the result. */
export const describeRedactionWarnings = (
  codes: readonly RedactionWarningCode[],
): string =>
  REDACTION_WARNING_CODES.filter((code) => codes.includes(code))
    .map((code) => WARNING_DESCRIPTIONS[code])
    .join(" ");

export const REDACTION_WARNING_KINDS = [
  "text",
  "inline_image",
  "image_xobject",
  "form_xobject",
  "vector_path",
  "shading",
  "annotation",
  "widget",
] as const;

export type RedactionWarningKindCounts = Partial<
  Record<(typeof REDACTION_WARNING_KINDS)[number] | "unknown", number>
>;

export const REDACTION_WARNINGS_HEADER =
  "X-DocKosha-Redaction-Warnings" as const;
