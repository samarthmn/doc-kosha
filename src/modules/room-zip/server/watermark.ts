import "server-only";

import { createHash } from "crypto";
import {
  BRANDING_ASSETS_BUCKET_NAME,
  BRANDING_LOGO_MAX_FILE_SIZE_BYTES,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  DOCUMENT_CONVERSION_MAX_INPUT_BYTES,
  PDF_PROCESSING_MAX_INPUT_BYTES,
} from "@/lib/constants";
import {
  resolveRequiredWatermarkDefinition,
  type BrandingRecord,
  type WatermarkDefinition,
} from "@/lib/branding";
import type { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  materializeWatermark,
  type WatermarkTemplateRow,
} from "@/lib/watermarks";
import { convertToPdfDirect } from "@/server/conversionService";
import { applyRequiredWatermark } from "@/server/requiredWatermark";
import { downloadToBufferBounded } from "@/server/storage";
import { applyWatermarkToPdf } from "@/server/watermarkService";

/**
 * Required watermarks for the background room ZIP, by the same rules as the
 * direct ZIP: the link's watermark template (or the workspace branding when
 * the link has none), burned into a PDF of each eligible file, with the
 * verified email and the request time as dynamic lines where the link asks
 * for them. The viewer's IP is never a dynamic line here: links that need it
 * get no background ZIP.
 */

type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

export type RoomZipWatermark = {
  definition: WatermarkDefinition | null;
  imageBytes?: ArrayBuffer;
  imageContentType?: string;
  imageFileName?: string;
  dynamicValues: Record<string, string>;
};

/**
 * The workspace branding a required watermark comes from could not be read.
 * Never treated as "no branding" (that would draw the default mark): callers
 * try again later or refuse.
 */
export class RoomZipWatermarkUnavailableError extends Error {
  constructor() {
    super("The workspace branding could not be read.");
    this.name = "RoomZipWatermarkUnavailableError";
  }
}

const toArrayBuffer = (buffer: Buffer): ArrayBuffer => {
  const arrayBuffer = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(arrayBuffer).set(buffer);
  return arrayBuffer;
};

/**
 * The link's required watermark, resolved once per step. Throws
 * `RoomZipWatermarkUnavailableError` when the branding cannot be read.
 */
export const resolveRoomZipWatermark = async (params: {
  supabase: ServiceClient;
  link: {
    workspace_id: string;
    watermark_id?: string | null;
    dynamic_watermark_email?: boolean | null;
    dynamic_watermark_datetime?: boolean | null;
  };
  verifiedEmail: string | null;
  requestedAt: Date;
}): Promise<RoomZipWatermark> => {
  const { supabase, link } = params;
  const dynamicValues: Record<string, string> = {};
  if (link.dynamic_watermark_email && params.verifiedEmail) {
    dynamicValues.email = params.verifiedEmail;
  }
  if (link.dynamic_watermark_datetime) {
    dynamicValues.datetime = params.requestedAt.toISOString();
  }

  if (link.watermark_id) {
    const { data: template } = await supabase
      .from("watermarks")
      .select("*")
      .eq("id", link.watermark_id)
      .eq("workspace_id", link.workspace_id)
      .maybeSingle();
    const materialized = template
      ? materializeWatermark(template as WatermarkTemplateRow)
      : null;
    // A deleted template is "no watermark available", never the branding.
    if (!materialized) return { definition: null, dynamicValues };
    let imageBytes: ArrayBuffer | undefined;
    let imageContentType: string | undefined;
    let imageFileName: string | undefined;
    if (materialized.imageStoragePath) {
      const image = await downloadToBufferBounded({
        logicalBucket: BRANDING_ASSETS_BUCKET_NAME,
        path: materialized.imageStoragePath,
        maxBytes: BRANDING_LOGO_MAX_FILE_SIZE_BYTES,
      });
      if (image.ok) {
        imageBytes = toArrayBuffer(image.buffer);
        imageContentType = image.contentType || undefined;
        imageFileName =
          materialized.imageStoragePath.split("/").pop() ?? "watermark-image";
      }
    }
    return {
      definition: {
        ...materialized.definition,
        pattern: materialized.pattern,
        rotationDeg: materialized.rotationDeg,
        xSpacing: materialized.xSpacing,
        ySpacing: materialized.ySpacing,
        mode: materialized.mode,
        imageWidthPt: materialized.imageWidthPt ?? undefined,
        imageHeightPt: materialized.imageHeightPt ?? undefined,
        imagePath: materialized.imageStoragePath ?? undefined,
      },
      imageBytes,
      imageContentType,
      imageFileName,
      dynamicValues,
    };
  }

  const { data: branding, error: brandingError } = await supabase
    .from("branding")
    .select("*")
    .eq("workspace_id", link.workspace_id)
    .maybeSingle();
  if (brandingError) {
    console.error("[room-zip] branding read failed", {
      workspaceId: link.workspace_id,
      error: brandingError,
    });
    throw new RoomZipWatermarkUnavailableError();
  }
  return {
    definition: resolveRequiredWatermarkDefinition(
      (branding as BrandingRecord | null) ?? null,
    ),
    dynamicValues,
  };
};

/**
 * A digest of what a resolved watermark draws: its definition, its image
 * bytes and which dynamic lines it has (not their values). It changes when a
 * template is edited in place, its image is replaced, the branding changes or
 * a dynamic line is turned on or off.
 */
export const roomZipWatermarkDigest = (watermark: RoomZipWatermark): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        definition: watermark.definition,
        image: watermark.imageBytes
          ? createHash("sha256")
              .update(new Uint8Array(watermark.imageBytes))
              .digest("hex")
          : null,
        imageContentType: watermark.imageContentType ?? null,
        lines: Object.keys(watermark.dynamicValues).sort(),
      }),
    )
    .digest("base64url");

/**
 * The digest of the link's required watermark as it would be drawn now for
 * this viewer, or null when the link requires none (members: null). Throws
 * `RoomZipWatermarkUnavailableError` when the branding cannot be read.
 */
export const currentRoomZipWatermarkDigest = async (params: {
  supabase: ServiceClient;
  link:
    | (Parameters<typeof resolveRoomZipWatermark>[0]["link"] & {
        apply_watermark: boolean | null;
      })
    | null;
  verifiedEmail: string | null;
}): Promise<string | null> => {
  if (!params.link?.apply_watermark) return null;
  return roomZipWatermarkDigest(
    await resolveRoomZipWatermark({
      supabase: params.supabase,
      link: params.link,
      verifiedEmail: params.verifiedEmail,
      // The digest names the dynamic lines, not their values.
      requestedAt: new Date(0),
    }),
  );
};

export type WatermarkedFileResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: "source_missing" | "watermark_failed" }
  | { ok: false; code: "storage_unavailable" };

type Download =
  | { ok: true; buffer: Buffer }
  | { ok: false; code: "source_missing" | "storage_unavailable" | "too_large" };

const download = async (
  bucket:
    | typeof DATA_ROOM_STORAGE_BUCKET_NAME
    | typeof DATA_ROOM_CONVERTED_BUCKET_NAME,
  path: string,
  maxBytes: number,
): Promise<Download> => {
  const result = await downloadToBufferBounded({
    logicalBucket: bucket,
    path,
    maxBytes,
  });
  if (result.ok) return { ok: true, buffer: result.buffer };
  if (result.status === 404) return { ok: false, code: "source_missing" };
  if (result.status === 413) return { ok: false, code: "too_large" };
  return { ok: false, code: "storage_unavailable" };
};

/**
 * One file as a watermarked PDF: the PDF itself, its finished conversion,
 * or a conversion made now, then the required watermark. Any failure of the
 * watermark refuses the file (and so the whole archive).
 */
export const watermarkedRoomZipFile = async (params: {
  document: {
    id: string;
    title: string | null;
    file_type: string | null;
    storage_path: string;
    converted_storage_path: string | null;
    conversion_status: string | null;
  };
  watermark: RoomZipWatermark;
  timeoutMs: () => number;
}): Promise<WatermarkedFileResult> => {
  const { document: doc, watermark } = params;
  const extension = (
    doc.file_type ||
    doc.storage_path.split(".").pop() ||
    ""
  ).toLowerCase();

  let pdf: Buffer | null = null;
  if (extension === "pdf") {
    const original = await download(
      DATA_ROOM_STORAGE_BUCKET_NAME,
      doc.storage_path,
      PDF_PROCESSING_MAX_INPUT_BYTES,
    );
    if (!original.ok) {
      return original.code === "too_large"
        ? { ok: false, code: "watermark_failed" }
        : { ok: false, code: original.code };
    }
    pdf = original.buffer;
  } else {
    if (doc.converted_storage_path && doc.conversion_status === "completed") {
      const converted = await download(
        DATA_ROOM_CONVERTED_BUCKET_NAME,
        doc.converted_storage_path,
        PDF_PROCESSING_MAX_INPUT_BYTES,
      );
      if (converted.ok) pdf = converted.buffer;
    }
    if (!pdf) {
      const original = await download(
        DATA_ROOM_STORAGE_BUCKET_NAME,
        doc.storage_path,
        DOCUMENT_CONVERSION_MAX_INPUT_BYTES,
      );
      if (!original.ok) {
        return original.code === "too_large"
          ? { ok: false, code: "watermark_failed" }
          : { ok: false, code: original.code };
      }
      const converted = await convertToPdfDirect({
        bytes: toArrayBuffer(original.buffer),
        fileExtension: extension || "bin",
        fileName: doc.title || `document.${extension || "bin"}`,
        timeoutMs: params.timeoutMs(),
      });
      if (
        !converted.ok ||
        converted.pdfBytes.byteLength > PDF_PROCESSING_MAX_INPUT_BYTES
      ) {
        if (!converted.ok) {
          console.error("[room-zip] conversion for a watermark failed", {
            documentId: doc.id,
            code: converted.code,
          });
        }
        return { ok: false, code: "watermark_failed" };
      }
      pdf = Buffer.from(converted.pdfBytes);
    }
  }

  const sourcePdf = pdf;
  const watermarked = await applyRequiredWatermark({
    definition: watermark.definition,
    apply: async (definition) => {
      const applied = await applyWatermarkToPdf({
        sourcePdf,
        definition,
        dynamicValues:
          Object.keys(watermark.dynamicValues).length > 0
            ? watermark.dynamicValues
            : undefined,
        imageBytes: watermark.imageBytes,
        imageContentType: watermark.imageContentType,
        imageFileName: watermark.imageFileName,
        timeoutMs: params.timeoutMs(),
      });
      return applied.ok
        ? { ok: true as const, value: Buffer.from(applied.pdf) }
        : applied;
    },
  });
  if (!watermarked.ok) {
    console.error("[room-zip] required watermark failed", {
      documentId: doc.id,
      code: watermarked.code,
      operation: watermarked.operation,
    });
    return { ok: false, code: "watermark_failed" };
  }
  if (watermarked.value.byteLength > PDF_PROCESSING_MAX_INPUT_BYTES) {
    return { ok: false, code: "watermark_failed" };
  }
  return { ok: true, bytes: watermarked.value };
};
