export const REDACTION_WARNING_CODES = ["over_redaction"] as const;

/**
 * Codes the engine adds for each kind of document data a redaction removed
 * (kind "document", page 0). They are routine and informational: they never
 * gate the user and are not reported to warning telemetry.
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
] as const;

export type RedactionWarningCode = (typeof REDACTION_WARNING_CODES)[number];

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
