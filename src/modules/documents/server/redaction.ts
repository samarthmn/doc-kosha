import "server-only";

import { z } from "zod";

import {
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  PDF_PROCESSING_MAX_INPUT_BYTES,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import {
  isCompletedConversionEligibleExtension,
  isPdfExtension,
} from "@/lib/fileTypes";
import type { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  getRedactionReadiness,
  isRedactionSourceCurrent,
  REDACTION_SOURCE_CHANGED,
} from "@/modules/documents/redactionSource";
import {
  runWithinOperationDeadline,
  type OperationDeadline,
} from "@/server/operationDeadline";
import {
  redactPdf,
  type OverRedaction,
  type RedactionWarningCode,
} from "@/server/redactionService";
import { downloadToBufferBounded } from "@/server/storage";

// The server side of `/api/documents/redaction`, shared with the redaction
// suggestions apply (Pre-AI item 21) so both send regions to the engine the
// same way. It loads the document through the client it is given (the
// signed-in user's client in the route, so row-level security applies), asks
// `canEdit` for the document's scope, picks the PDF to redact (a PDF's own
// file, or an Office file's completed conversion), downloads it within the
// processing limit and the deadline, and runs the engine. Nothing is saved
// here.

const REDACTION_MAX_AREAS = 800;

/** One region: zero-based page, percent of the page as displayed. */
const redactionAreaSchema = z.object({
  pageIndex: z.number().int().min(0),
  left: z.number().finite().min(0).max(100),
  top: z.number().finite().min(0).max(100),
  width: z.number().finite().gt(0).max(100),
  height: z.number().finite().gt(0).max(100),
});

export type RedactionArea = z.infer<typeof redactionAreaSchema>;

export const redactionAreasSchema = z
  .array(redactionAreaSchema)
  .min(1)
  .max(REDACTION_MAX_AREAS)
  .refine(
    (items) => items.every((item) => item.left + item.width <= 100),
    "Redaction boxes must stay inside page bounds",
  )
  .refine(
    (items) => items.every((item) => item.top + item.height <= 100),
    "Redaction boxes must stay inside page bounds",
  );

const DOCUMENT_COLUMNS =
  "id,workspace_id,data_room_id,folder_id,title,file_type,storage_path,converted_storage_path,conversion_status,num_pages" as const;

export type RedactionSourceDocument = {
  id: string;
  workspace_id: string;
  data_room_id: string | null;
  folder_id: string | null;
  title: string | null;
  file_type: string | null;
  storage_path: string | null;
  converted_storage_path: string | null;
  conversion_status: string | null;
  num_pages: number | null;
};

type RedactionBucket =
  | typeof STORAGE_BUCKET_NAME
  | typeof DATA_ROOM_STORAGE_BUCKET_NAME
  | typeof CONVERTED_STORAGE_BUCKET_NAME
  | typeof DATA_ROOM_CONVERTED_BUCKET_NAME;

/** A client that can read `documents` (session or service role). */
type DocumentsReader = Pick<
  ReturnType<typeof createSupabaseServiceClient>,
  "from"
>;

/** A refusal with its own status and message. */
export type DocumentRedactionRefusal = {
  ok: false;
  kind: "refused";
  status: number;
  error: string;
  code?: string;
  /** Zero-based pages the refusal is about. */
  pages?: number[];
};

export type DocumentRedactionOutcome =
  | {
      ok: true;
      pdfBytes: ArrayBuffer;
      /** The engine's count, else the document's stored count. */
      pageCount: number | null;
      warningCodes: RedactionWarningCode[];
      overRedactions: OverRedaction[];
      document: RedactionSourceDocument;
      /** The file that was redacted. Server-side only. */
      source: { logicalBucket: RedactionBucket; path: string };
    }
  | DocumentRedactionRefusal
  /** The engine failed; map with `toPublicEngineErrorResponse`. */
  | {
      ok: false;
      kind: "engine";
      failure: Extract<Awaited<ReturnType<typeof redactPdf>>, { ok: false }>;
    };

export type DocumentRedactionDeps = {
  redact?: typeof redactPdf;
  download?: typeof downloadToBufferBounded;
};

export const refused = (
  status: number,
  error: string,
  code?: string,
  pages?: number[],
): DocumentRedactionRefusal => ({
  ok: false,
  kind: "refused",
  status,
  error,
  ...(code ? { code } : {}),
  ...(pages ? { pages } : {}),
});

/**
 * Redacts the document's current PDF in memory. Throws only what the engine
 * deadline helpers throw (an engine failure the route already maps).
 */
export const runDocumentRedaction = async (
  params: {
    supabase: DocumentsReader;
    workspaceId: string;
    documentId: string;
    redactions: RedactionArea[];
    /**
     * The file the regions were marked on. When set, another current file is
     * refused: the regions belong to the pages of this one.
     */
    openedSource?: { storagePath: string; convertedStoragePath: string | null };
    deadline: OperationDeadline;
    canEdit: (document: RedactionSourceDocument) => Promise<boolean>;
    /** Looks at the document and its PDF first; a refusal stops here. */
    inspectSource?: (
      document: RedactionSourceDocument,
      pdf: Uint8Array,
    ) => Promise<DocumentRedactionRefusal | null>;
  },
  deps: DocumentRedactionDeps = {},
): Promise<DocumentRedactionOutcome> => {
  const { data, error: docError } = await params.supabase
    .from("documents")
    .select(DOCUMENT_COLUMNS)
    .eq("id", params.documentId)
    .eq("workspace_id", params.workspaceId)
    .maybeSingle();

  if (docError) {
    console.error("[documents.redaction] failed to load document", docError);
    return refused(500, "Failed to load document");
  }
  if (!data) return refused(404, "Not found");
  const doc = data as unknown as RedactionSourceDocument;

  if (!(await params.canEdit(doc))) return refused(403, "Forbidden");

  if (
    params.openedSource &&
    !isRedactionSourceCurrent(doc, params.openedSource)
  ) {
    const { status, error, code } = REDACTION_SOURCE_CHANGED;
    return refused(status, error, code);
  }

  const ext = (doc.file_type ?? "").toLowerCase();
  let sourcePath: string | null = null;
  let sourceBucket: RedactionBucket | null = null;

  const readiness = getRedactionReadiness(doc);
  if (!readiness.ready) {
    return refused(
      isCompletedConversionEligibleExtension(ext) ? 409 : 400,
      readiness.reason,
    );
  }
  if (isPdfExtension(ext)) {
    sourcePath = doc.storage_path ?? null;
    sourceBucket = doc.data_room_id
      ? DATA_ROOM_STORAGE_BUCKET_NAME
      : STORAGE_BUCKET_NAME;
  } else {
    sourcePath = doc.converted_storage_path;
    sourceBucket = doc.data_room_id
      ? DATA_ROOM_CONVERTED_BUCKET_NAME
      : CONVERTED_STORAGE_BUCKET_NAME;
  }

  if (!sourcePath || !sourceBucket) {
    return refused(409, "Document source is not available");
  }
  const bucket = sourceBucket;
  const path = sourcePath;

  const source = await runWithinOperationDeadline(params.deadline, {
    operation: "redaction",
    format: "pdf",
    run: async () =>
      (deps.download ?? downloadToBufferBounded)({
        logicalBucket: bucket,
        path,
        maxBytes: PDF_PROCESSING_MAX_INPUT_BYTES,
      }),
  });

  if (!source.ok) {
    if (source.status === 413) {
      return refused(413, "This PDF is too large to redact.");
    }
    return refused(
      source.status >= 400 ? source.status : 500,
      "Unable to load source PDF",
    );
  }

  const refusal = await params.inspectSource?.(doc, source.buffer);
  if (refusal) return refusal;

  const redacted = await (deps.redact ?? redactPdf)({
    sourcePdf: source.buffer,
    redactions: params.redactions,
    deadlineAt: params.deadline.deadlineAt,
  });
  if (!redacted.ok) return { ok: false, kind: "engine", failure: redacted };

  const fallbackPageCount =
    typeof doc.num_pages === "number" && doc.num_pages > 0
      ? doc.num_pages
      : null;
  return {
    ok: true,
    pdfBytes: redacted.pdfBytes,
    pageCount: redacted.pageCount ?? fallbackPageCount,
    warningCodes: redacted.warningCodes,
    overRedactions: redacted.overRedactions,
    document: doc,
    source: { logicalBucket: bucket, path },
  };
};
