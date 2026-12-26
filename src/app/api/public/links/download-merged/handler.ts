import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  BRANDING_ASSETS_BUCKET_NAME,
  BRANDING_LOGO_MAX_FILE_SIZE_BYTES,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  DOCUMENT_CONVERSION_MAX_INPUT_BYTES,
  MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
  MERGED_DOWNLOAD_OPERATION_TIMEOUT_MS,
  PDF_MERGE_MAX_TOTAL_BYTES,
} from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  resolveRequiredWatermarkDefinition,
  type BrandingRecord,
} from "@/lib/branding";
import {
  materializeWatermark,
  type WatermarkTemplateRow,
} from "@/lib/watermarks";
import { signVerifiedEmailCookie } from "@/server/cookieHelper";
import { getMimeType, sanitizeFileName } from "@/server/storage/downloadUtils";
import { extractClientIp } from "@/server/requestIp";
import { convertToPdfDirect } from "@/server/conversionService";
import {
  evaluateWorkspaceBandwidthLimit,
  trackWorkspaceBandwidth,
} from "@/server/workspaceUsage";
import { mergePdfs } from "@/server/watermarkService";
import {
  downloadToBufferBounded,
  getObjectByteLength,
  type LogicalBucket,
} from "@/server/storage";
import { isWatermarkEligibleDocument } from "@/server/watermarkPolicy";
import {
  createOperationDeadline,
  remainingOperationTimeMs,
  runWithinOperationDeadline,
  type OperationDeadline,
} from "@/server/operationDeadline";
import {
  engineFailureSchema,
  toPublicEngineErrorResponse,
  type EngineFailureResult,
} from "@/server/engineErrors";
import { signLinkAccessCookie } from "@/server/linkAccessCookie";
import type {
  PublicLinkViewer,
  RouteGate,
} from "@/modules/public-links/server/accessDecision";

export type DocumentRecord = {
  id: string;
  title: string | null;
  file_type: string | null;
  storage_path: string | null;
  converted_storage_path: string | null;
  conversion_status: string | null;
  workspace_id: string | null;
  data_room_id: string | null;
  folder_id: string | null;
};

type BufferResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; status: number; message: string }
  | (EngineFailureResult & { status: number });

type MergeInputPreflight =
  | { ok: true; document: DocumentRecord }
  | { ok: false; status: number; message: string; documentId: string };

const mapWithConcurrency = async <TInput, TOutput>(
  inputs: TInput[],
  concurrency: number,
  mapper: (input: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> => {
  const results = new Map<number, { value: TOutput }>();
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), inputs.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < inputs.length) {
        const index = nextIndex;
        nextIndex += 1;
        results.set(index, { value: await mapper(inputs[index], index) });
      }
    }),
  );
  return inputs.map((_input, index) => {
    const result = results.get(index);
    if (!result) throw new Error("Bounded map did not produce every result");
    return result.value;
  });
};

const preflightMergeInput = async (
  document: DocumentRecord,
  deadline: OperationDeadline,
): Promise<MergeInputPreflight> => {
  const extension = (
    document.file_type ||
    document.storage_path?.split(".").pop() ||
    ""
  ).toLowerCase();
  const useConverted = Boolean(
    extension !== "pdf" &&
    document.conversion_status === "completed" &&
    document.converted_storage_path,
  );
  const selectedPath = useConverted
    ? document.converted_storage_path
    : document.storage_path;
  if (!selectedPath) {
    return {
      ok: false,
      status: 404,
      message: "Document source is unavailable",
      documentId: document.id,
    };
  }
  let path: string = selectedPath;
  let logicalBucket: LogicalBucket = useConverted
    ? DATA_ROOM_CONVERTED_BUCKET_NAME
    : DATA_ROOM_STORAGE_BUCKET_NAME;
  let size = await runWithinOperationDeadline(deadline, {
    operation: "merge",
    format: "pdf",
    reserveMs: MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
    run: async () => getObjectByteLength({ logicalBucket, path }),
  });
  // A completed row can outlive a missing immutable conversion object. The
  // later materialization step already repairs/falls back, so preflight the
  // original here instead of failing an otherwise viewable document.
  if (
    useConverted &&
    !size.ok &&
    size.status === 404 &&
    document.storage_path
  ) {
    path = document.storage_path;
    logicalBucket = DATA_ROOM_STORAGE_BUCKET_NAME;
    size = await runWithinOperationDeadline(deadline, {
      operation: "merge",
      format: "pdf",
      reserveMs: MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
      run: async () => getObjectByteLength({ logicalBucket, path }),
    });
  }
  if (!size.ok) {
    return {
      ok: false,
      status: size.status,
      message: size.message,
      documentId: document.id,
    };
  }
  const maxBytes =
    logicalBucket === DATA_ROOM_CONVERTED_BUCKET_NAME || extension === "pdf"
      ? PDF_MERGE_MAX_TOTAL_BYTES
      : DOCUMENT_CONVERSION_MAX_INPUT_BYTES;
  if (size.byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      message: "Document exceeds the merged-download input limit",
      documentId: document.id,
    };
  }
  return { ok: true, document };
};

const downloadFileBuffer = async (
  _client: ReturnType<typeof createSupabaseServiceClient>,
  bucket: LogicalBucket,
  path: string,
  maxBytes: number,
  deadline: OperationDeadline,
): Promise<BufferResult> => {
  const result = await runWithinOperationDeadline(deadline, {
    operation: "merge",
    format: "pdf",
    reserveMs: MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
    run: async () =>
      downloadToBufferBounded({
        logicalBucket: bucket,
        path,
        maxBytes,
      }),
  });

  if (!result.ok) {
    return { ok: false, status: result.status, message: result.message };
  }

  return { ok: true, buffer: result.buffer };
};

const bufferToArrayBuffer = (buffer: Buffer): ArrayBuffer => {
  const arrayBuffer = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(arrayBuffer).set(buffer);
  return arrayBuffer;
};

const ensurePdfBuffer = async (
  client: ReturnType<typeof createSupabaseServiceClient>,
  doc: DocumentRecord,
  maxPdfBytes: number,
  deadline: OperationDeadline,
): Promise<BufferResult> => {
  if (maxPdfBytes <= 0) {
    return {
      ok: false,
      status: 413,
      message: "Merged PDF size limit reached",
    };
  }

  const originalExt = (
    doc.file_type ||
    doc.storage_path?.split(".").pop() ||
    ""
  ).toLowerCase();

  if (originalExt === "pdf" && doc.storage_path) {
    return downloadFileBuffer(
      client,
      DATA_ROOM_STORAGE_BUCKET_NAME,
      doc.storage_path,
      maxPdfBytes,
      deadline,
    );
  }

  if (doc.converted_storage_path && doc.conversion_status === "completed") {
    const converted = await downloadFileBuffer(
      client,
      DATA_ROOM_CONVERTED_BUCKET_NAME,
      doc.converted_storage_path,
      maxPdfBytes,
      deadline,
    );
    if (converted.ok) {
      return converted;
    }
  }

  if (!doc.storage_path) {
    return { ok: false, status: 500, message: "Document storage path missing" };
  }

  const original = await downloadFileBuffer(
    client,
    DATA_ROOM_STORAGE_BUCKET_NAME,
    doc.storage_path,
    DOCUMENT_CONVERSION_MAX_INPUT_BYTES,
    deadline,
  );
  if (!original.ok) return original;

  const pdfResult = await convertToPdfDirect({
    bytes: bufferToArrayBuffer(original.buffer),
    fileExtension: originalExt || "bin",
    fileName: doc.title || `document.${originalExt || "bin"}`,
    timeoutMs: remainingOperationTimeMs(
      deadline,
      Date.now(),
      MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
    ),
  });

  if (!pdfResult.ok) {
    return pdfResult;
  }
  if (pdfResult.pdfBytes.byteLength > maxPdfBytes) {
    return {
      ok: false,
      status: 413,
      message: "Converted PDF exceeds the remaining merged PDF size limit",
    };
  }
  return { ok: true, buffer: Buffer.from(pdfResult.pdfBytes) };
};

const downloadWatermarkImage = async (
  _client: ReturnType<typeof createSupabaseServiceClient>,
  path: string | null | undefined,
  deadline: OperationDeadline,
): Promise<{
  bytes: ArrayBuffer | null;
  contentType?: string;
  name?: string;
}> => {
  if (!path) return { bytes: null };

  const result = await runWithinOperationDeadline(deadline, {
    operation: "watermark",
    format: "pdf",
    reserveMs: MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
    run: async () =>
      downloadToBufferBounded({
        logicalBucket: BRANDING_ASSETS_BUCKET_NAME,
        path,
        maxBytes: BRANDING_LOGO_MAX_FILE_SIZE_BYTES,
      }),
  });

  if (!result.ok) {
    return { bytes: null };
  }

  // Convert Buffer to ArrayBuffer
  const bytes = bufferToArrayBuffer(result.buffer);

  return {
    bytes,
    contentType: result.contentType || undefined,
    name: path.split("/").pop() ?? "watermark-image",
  };
};

const resolveWatermarkForLink = async (params: {
  client: ReturnType<typeof createSupabaseServiceClient>;
  link: {
    workspace_id: string;
    watermark_id?: string | null;
  };
  deadline: OperationDeadline;
}) => {
  const { client, link, deadline } = params;
  if (link.watermark_id) {
    const { data: tplRow } = await client
      .from("watermarks")
      .select("*")
      .eq("id", link.watermark_id)
      .eq("workspace_id", link.workspace_id)
      .maybeSingle();
    const materialized = tplRow
      ? materializeWatermark(tplRow as WatermarkTemplateRow)
      : null;
    if (materialized) {
      const downloaded = await downloadWatermarkImage(
        client,
        materialized.imageStoragePath ?? undefined,
        deadline,
      );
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
        imageBytes: downloaded.bytes ?? undefined,
        imageContentType: downloaded.contentType,
        imageFileName: downloaded.name,
      };
    }
    // Template was deleted — do not fall back to branding; treat as
    // "no watermark available".
    return { definition: null };
  }

  const { data: brandingRow } = await client
    .from("branding")
    .select("*")
    .eq("workspace_id", link.workspace_id)
    .maybeSingle();
  const definition = resolveRequiredWatermarkDefinition(
    (brandingRow as BrandingRecord | null) ?? null,
  );
  return { definition };
};

const RequestSchema = z.object({
  linkId: z.string().uuid(),
  dataRoomId: z.string().uuid(),
});

const MAX_MERGE_DOCS = 25;
export const ROOM_LIST_FAILED_MESSAGE = "This room's files couldn't load.";

const createBandwidthLimitResponse = () =>
  NextResponse.json(
    { error: "Bandwidth limit reached", code: "BANDWIDTH_LIMIT_REACHED" },
    { status: 403 },
  );

export type MergedDownloadGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  dataRoomId: string;
};

/** The link settings the merged PDF is built with. */
export type MergedDownloadLink = {
  id: string;
  workspace_id: string;
  apply_watermark: boolean;
  password_hash: string | null;
  watermark_id?: string | null;
  dynamic_watermark_email?: boolean | null;
  dynamic_watermark_ip?: boolean | null;
  dynamic_watermark_datetime?: boolean | null;
};

/** What the merged PDF is built from, on either path. */
export type MergedDownloadAccess = {
  allowed: true;
  link: MergedDownloadLink;
  /** The room's files the viewer may take, sorted by title. */
  documents: DocumentRecord[];
  viewer: PublicLinkViewer;
};

export type MergedDownloadGate = RouteGate<
  MergedDownloadGateInput,
  MergedDownloadAccess
>;

/** `POST /api/public/links/download-merged` with the gate stage of either path. */
export const handleMergedDownload = async (
  req: NextRequest,
  gate: MergedDownloadGate,
): Promise<Response> => {
  const deadline = createOperationDeadline(
    MERGED_DOWNLOAD_OPERATION_TIMEOUT_MS,
  );
  try {
    const body = await req.json();
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const { linkId, dataRoomId } = parsed.data;
    const supabase = createSupabaseServiceClient();
    const access = await gate({ req, supabase, linkId, dataRoomId });
    if (access instanceof Response) return access;
    const {
      link,
      viewer: {
        resourceType,
        resourceId,
        accessCookieName,
        emailCookieName,
        verifiedEmail,
      },
    } = access;
    let documents = access.documents;

    // A merged PDF can represent only PDFs and convertible document formats.
    // Media remains available through its original file/ZIP download paths.
    documents = documents.filter((document) =>
      isWatermarkEligibleDocument({
        fileType: document.file_type,
        storagePath: document.storage_path,
      }),
    );

    if (documents.length === 0) {
      return NextResponse.json(
        { error: "No PDF-compatible documents to merge" },
        { status: 404 },
      );
    }
    if (documents.length > MAX_MERGE_DOCS) {
      return NextResponse.json(
        { error: `Too many documents to merge (max ${MAX_MERGE_DOCS})` },
        { status: 413 },
      );
    }

    const workspaceId = link.workspace_id;
    const currentBandwidthEvaluation = await evaluateWorkspaceBandwidthLimit(
      workspaceId,
      0,
    );
    if (currentBandwidthEvaluation.shouldBlock) {
      return createBandwidthLimitResponse();
    }

    let watermarkDefinition = null;
    let imageBytes: ArrayBuffer | undefined;
    let imageContentType: string | undefined;
    let imageFileName: string | undefined;

    if (link.apply_watermark) {
      const resolved = await resolveWatermarkForLink({
        client: supabase,
        link: {
          workspace_id: link.workspace_id,
          watermark_id: link.watermark_id ?? null,
        },
        deadline,
      });
      watermarkDefinition = resolved.definition ?? null;
      imageBytes = resolved.imageBytes;
      imageContentType = resolved.imageContentType;
      imageFileName = resolved.imageFileName;
      if (!watermarkDefinition) {
        console.error(
          "[Public Merged Download] Required watermark definition is missing",
          { linkId: link.id, workspaceId: link.workspace_id },
        );
        return NextResponse.json(
          { error: "Unable to prepare secure download" },
          { status: 503 },
        );
      }
    }

    // The watermark image and source PDFs share the wasm engine's aggregate
    // merge ceiling. Each storage read is bounded by the remaining budget.
    const mergeBudgetBytes =
      PDF_MERGE_MAX_TOTAL_BYTES - (imageBytes?.byteLength ?? 0);

    // Complete bounded HEAD/range preflight for every requested input before
    // downloading or converting any bytes. mapWithConcurrency preserves the
    // requested document order in its returned array.
    const preflight = await mapWithConcurrency(documents, 4, async (document) =>
      preflightMergeInput(document, deadline),
    );
    const preflightFailure = preflight.find((result) => !result.ok);
    if (preflightFailure && !preflightFailure.ok) {
      console.error("[Public Merged Download] input preflight failed", {
        documentId: preflightFailure.documentId,
        status: preflightFailure.status,
      });
      return NextResponse.json(
        { error: "Unable to prepare merged download" },
        { status: preflightFailure.status },
      );
    }

    const pdfBuffers: Buffer[] = [];
    let totalBytes = 0;
    for (const result of preflight) {
      if (!result.ok) continue;
      const doc = result.document;
      const remainingPdfBytes = mergeBudgetBytes - totalBytes;
      const pdfResult = await ensurePdfBuffer(
        supabase,
        doc,
        remainingPdfBytes,
        deadline,
      );
      if (!pdfResult.ok) {
        console.error("[Public Merged Download] PDF preparation failed", {
          documentId: doc.id,
          status: pdfResult.status,
          message: pdfResult.message,
        });
        if ("code" in pdfResult) {
          const publicFailure = toPublicEngineErrorResponse(pdfResult);
          return NextResponse.json(publicFailure.body, {
            status: publicFailure.status,
          });
        }
        return NextResponse.json(
          {
            error:
              pdfResult.status === 404
                ? "File not available"
                : "Unable to prepare merged download",
          },
          { status: pdfResult.status },
        );
      }
      pdfBuffers.push(pdfResult.buffer);
      totalBytes += pdfResult.buffer.byteLength;
      if (totalBytes > mergeBudgetBytes) {
        return NextResponse.json(
          { error: `Merged PDF too large (max ${mergeBudgetBytes} bytes)` },
          { status: 413 },
        );
      }
    }

    const dynamicValues: Record<string, string> = {};
    if (link.dynamic_watermark_email && verifiedEmail) {
      dynamicValues.email = verifiedEmail;
    }
    if (link.dynamic_watermark_ip) {
      const clientIp = extractClientIp(req);
      if (clientIp) dynamicValues.ip = clientIp;
    }
    if (
      (link as { dynamic_watermark_datetime?: boolean })
        .dynamic_watermark_datetime
    ) {
      dynamicValues.datetime = new Date().toISOString();
    }

    const mergeResult = await mergePdfs({
      pdfs: pdfBuffers,
      definition: watermarkDefinition,
      dynamicValues:
        Object.keys(dynamicValues).length > 0 ? dynamicValues : undefined,
      imageBytes,
      imageContentType,
      imageFileName,
      timeoutMs: remainingOperationTimeMs(
        deadline,
        Date.now(),
        MERGED_DOWNLOAD_FINALIZE_RESERVE_MS,
      ),
    });

    if (!mergeResult.ok) {
      console.error("[Public Merged Download] merge failed", {
        status: mergeResult.status,
        message: mergeResult.message,
      });
      const publicFailure = toPublicEngineErrorResponse(mergeResult);
      return NextResponse.json(publicFailure.body, {
        status: publicFailure.status,
      });
    }

    const mergedBuffer = Buffer.from(mergeResult.pdf);
    const projectedBandwidthEvaluation = await evaluateWorkspaceBandwidthLimit(
      workspaceId,
      mergedBuffer.byteLength,
    );
    if (projectedBandwidthEvaluation.shouldBlock) {
      return createBandwidthLimitResponse();
    }

    void trackWorkspaceBandwidth(workspaceId, mergedBuffer.byteLength, 1);

    const contentType = getMimeType("pdf");
    const fileName = sanitizeFileName("data-room", "pdf");
    const response = new NextResponse(mergeResult.pdf, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": mergedBuffer.byteLength.toString(),
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store",
      },
    });

    const refreshedAccessValue = signLinkAccessCookie({
      resourceType,
      resourceId,
      linkId,
      passwordHash: link.password_hash,
    });
    response.cookies.set(accessCookieName, refreshedAccessValue, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60,
      path: "/",
    });

    if (verifiedEmail) {
      const refreshedEmailValue = signVerifiedEmailCookie({
        email: verifiedEmail,
        resourceType,
        resourceId,
        linkId,
        exp: Date.now() + 60 * 60 * 1000,
      });
      response.cookies.set(emailCookieName, refreshedEmailValue, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 60 * 60,
        path: "/",
      });
    }

    return response;
  } catch (err) {
    const parsedFailure = engineFailureSchema.safeParse(err);
    if (parsedFailure.success) {
      const publicFailure = toPublicEngineErrorResponse(parsedFailure.data);
      return NextResponse.json(publicFailure.body, {
        status: publicFailure.status,
      });
    }
    console.error("[Public Download Merged] Unexpected error", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
};
