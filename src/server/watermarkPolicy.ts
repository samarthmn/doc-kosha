import type { WatermarkDefinition } from "@/lib/branding";
import {
  isCompletedConversionEligibleExtension,
  isPdfExtension,
} from "@/lib/fileTypes";
import { getMimeType } from "@/server/storage/downloadUtils";

type ByteSource = ArrayBuffer | Uint8Array;

/**
 * How a watermark link marks a file: PDF and Office files get it burned in
 * (as today), images and video show it on screen over the file, and audio and
 * everything else have no mark. Pure, so the viewer can use it too.
 */
export type FileWatermarkMode = "burned_in" | "on_screen" | "none";

// The types the file and download routes burn the mark into: PDFs and every
// format converted to PDF first (see `isWatermarkEligibleDocument`).
const BURNED_IN_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel.sheet.macroenabled.12",
  "text/csv",
  "text/markdown",
]);

export const watermarkModeFor = (mimeType: string): FileWatermarkMode => {
  const essence = (mimeType.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (BURNED_IN_MIME_TYPES.has(essence)) return "burned_in";
  if (essence.startsWith("image/") || essence.startsWith("video/")) {
    return "on_screen";
  }
  return "none";
};

/** `watermarkModeFor` for a stored file type (an extension such as "png"). */
export const watermarkModeForFileType = (
  fileType: string | null | undefined,
): FileWatermarkMode => {
  const extension = (fileType ?? "").trim().toLowerCase().replace(/^\./, "");
  return extension ? watermarkModeFor(getMimeType(extension)) : "none";
};

const extensionFromStoragePath = (
  storagePath: string | null | undefined,
): string => {
  const withoutQuery = (storagePath ?? "").split(/[?#]/, 1)[0] ?? "";
  const fileName = withoutQuery.split("/").pop() ?? "";
  const dotIndex = fileName.lastIndexOf(".");
  return dotIndex >= 0 ? fileName.slice(dotIndex + 1) : "";
};

export const isWatermarkEligibleDocument = (params: {
  fileType: string | null | undefined;
  storagePath: string | null | undefined;
}): boolean => {
  const declaredExtension = (params.fileType ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\./, "");
  const pathExtension = extensionFromStoragePath(params.storagePath);
  return [declaredExtension, pathExtension].some(
    (extension) =>
      isPdfExtension(extension) ||
      isCompletedConversionEligibleExtension(extension),
  );
};

export const requiredWatermarkImageError = (
  definition: WatermarkDefinition | null | undefined,
  imageBytes: ByteSource | null | undefined,
): string | null => {
  if (!definition) return null;
  const needsImage =
    definition.mode === "image" || definition.mode === "hybrid";
  if (!needsImage) return null;
  if (imageBytes && imageBytes.byteLength > 0) return null;
  return `Watermark mode "${definition.mode}" requires its image asset`;
};
