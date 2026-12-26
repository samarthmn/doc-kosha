import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import { REDACTION_OPERATION_TIMEOUT_MS } from "@/lib/constants";
import {
  buildRedactionWarningsHeader,
  REDACTION_WARNINGS_HEADER,
} from "@/server/redactionService";
import { createOperationDeadline } from "@/server/operationDeadline";
import {
  engineFailureSchema,
  toPublicEngineErrorResponse,
} from "@/server/engineErrors";
import {
  canEditDocumentsScope,
  requireAuthenticatedUser,
} from "@/modules/document-versioning/server/access";
import { isDocumentVersioningError } from "@/modules/document-versioning/server/errors";
import { storedSourcePathSchema } from "@/modules/document-versioning/server/schemas";
import { REDACTION_SOURCE_REQUIRED } from "@/modules/documents/redactionSource";
import {
  redactionAreasSchema,
  runDocumentRedaction,
} from "@/modules/documents/server/redaction";

const BodySchema = z.object({
  workspaceId: z.string().uuid(),
  documentId: z.string().uuid(),
  redactions: redactionAreasSchema,
  /**
   * The file the regions were marked on, as the page opened it. Without it
   * nothing is redacted: the regions may belong to another file.
   */
  expectedStoragePath: storedSourcePathSchema.optional(),
  expectedConvertedStoragePath: storedSourcePathSchema.nullable().optional(),
});

export async function POST(req: NextRequest) {
  const deadline = createOperationDeadline(REDACTION_OPERATION_TIMEOUT_MS);
  try {
    await requireAuthenticatedUser();

    const json = await req.json().catch(() => null);
    const parsed = BodySchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const { workspaceId, documentId, redactions, expectedStoragePath } =
      parsed.data;
    if (!expectedStoragePath) {
      const { status, code, error } = REDACTION_SOURCE_REQUIRED;
      return NextResponse.json({ error, code }, { status });
    }
    const supabase = await createSupabaseServerClient();

    // The shared server logic (also used by redaction suggestions, item 21):
    // load through the user's client, check edit rights, pick the PDF,
    // download it within limits and run the engine.
    const redacted = await runDocumentRedaction({
      supabase,
      workspaceId,
      documentId,
      redactions,
      openedSource: {
        storagePath: expectedStoragePath,
        convertedStoragePath: parsed.data.expectedConvertedStoragePath ?? null,
      },
      deadline,
      canEdit: (doc) =>
        canEditDocumentsScope({
          workspaceId,
          dataRoomId: doc.data_room_id ?? null,
        }),
    });

    if (!redacted.ok) {
      if (redacted.kind === "refused") {
        return NextResponse.json(
          {
            error: redacted.error,
            ...(redacted.code ? { code: redacted.code } : {}),
          },
          { status: redacted.status },
        );
      }
      const publicFailure = toPublicEngineErrorResponse(redacted.failure);
      return NextResponse.json(publicFailure.body, {
        status: publicFailure.status,
      });
    }

    const headers = new Headers({
      "Content-Type": "application/pdf",
      "Cache-Control": "private, max-age=0, no-store",
    });

    if (redacted.pageCount) {
      headers.set("X-Redaction-Page-Count", String(redacted.pageCount));
    }
    // Stable enum codes only; never forward warning messages or document data.
    const warningHeader = buildRedactionWarningsHeader(redacted.warningCodes);
    if (warningHeader) {
      headers.set(REDACTION_WARNINGS_HEADER, warningHeader);
    }

    return new Response(redacted.pdfBytes, {
      status: 200,
      headers,
    });
  } catch (error) {
    const parsedFailure = engineFailureSchema.safeParse(error);
    if (parsedFailure.success) {
      const publicFailure = toPublicEngineErrorResponse(parsedFailure.data);
      return NextResponse.json(publicFailure.body, {
        status: publicFailure.status,
      });
    }
    if (isDocumentVersioningError(error) && error.code === "unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    console.error("[documents.redaction] unexpected error", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
