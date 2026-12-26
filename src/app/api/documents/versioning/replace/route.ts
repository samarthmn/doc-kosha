import { after, NextRequest, NextResponse } from "next/server";
import {
  replaceWithVersioning,
  versioningReplaceSchema,
} from "@/modules/document-versioning";
import {
  canEditDocumentsScope,
  requireAuthenticatedUser,
} from "@/modules/document-versioning/server/access";
import {
  isDocumentVersioningError,
  VersioningPreMutationConflictError,
} from "@/modules/document-versioning/server/errors";
import { validateVersioningReplaceStoragePaths } from "@/modules/document-versioning/server/replaceStoragePaths";
import { verifyReplacementUpload } from "@/modules/documents/server/finishUpload";
import { findDocumentByStoragePath } from "@/modules/documents/server/uploadCompletions";
import {
  REDACTION_SOURCE_CHANGED,
  REDACTION_SOURCE_REQUIRED,
} from "@/modules/documents/redactionSource";
import { ensurePdfFileName } from "@/modules/documents/redactionNaming";
import { recordDocumentFileChange } from "@/modules/documents/server/documentLifecycle";

export async function POST(req: NextRequest) {
  try {
    const user = await requireAuthenticatedUser();

    const body = await req.json().catch(() => ({}));
    const parsed = versioningReplaceSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    // A redaction names the file it was made from and is saved only over it.
    const isRedaction = parsed.data.reason === "redaction";
    if (isRedaction && !parsed.data.expectedStoragePath) {
      const { status, code, error } = REDACTION_SOURCE_REQUIRED;
      return NextResponse.json({ error, code }, { status });
    }

    const storagePaths = validateVersioningReplaceStoragePaths({
      workspaceId: parsed.data.workspaceId,
      storagePath: parsed.data.uploaded.storagePath,
      convertedStoragePath: parsed.data.uploaded.convertedStoragePath ?? null,
    });
    if (!storagePaths.ok) {
      return NextResponse.json(
        { error: "Invalid storagePath" },
        { status: 400 },
      );
    }

    const canEdit = await canEditDocumentsScope({
      workspaceId: parsed.data.workspaceId,
      dataRoomId: parsed.data.uploaded.dataRoomId ?? null,
    });

    if (!canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // With UPLOAD_FINISH_MODE=server the stored file is checked here too
    // (size from storage, real type from its first bytes), so this route
    // cannot record what the finish route would refuse. In client mode the
    // claimed size is used, as before.
    const verified = await verifyReplacementUpload({
      workspaceId: parsed.data.workspaceId,
      storagePath: storagePaths.storagePath,
      dataRoomId: parsed.data.uploaded.dataRoomId ?? null,
      fileType: parsed.data.uploaded.fileType,
      claimedSizeBytes: parsed.data.uploaded.sizeBytes,
    });
    if (!verified.ok) {
      return NextResponse.json(verified.body, { status: verified.status });
    }

    const replacement = await replaceWithVersioning({
      workspaceId: parsed.data.workspaceId,
      documentId: parsed.data.documentId,
      expectedStoragePath: isRedaction
        ? parsed.data.expectedStoragePath
        : undefined,
      nameFromCurrent: isRedaction ? ensurePdfFileName : undefined,
      uploaded: {
        storagePath: storagePaths.storagePath,
        convertedStoragePath: storagePaths.convertedStoragePath,
        conversionStatus: parsed.data.uploaded.conversionStatus,
        sizeBytes: verified.sizeBytes,
        numPages: parsed.data.uploaded.numPages ?? null,
        title: parsed.data.uploaded.title,
        fileType: parsed.data.uploaded.fileType,
        folderId: parsed.data.uploaded.folderId,
        dataRoomId: parsed.data.uploaded.dataRoomId ?? null,
      },
    }).catch((error: unknown) => {
      if (isDocumentVersioningError(error) && error.code === "version_changed")
        return null;
      throw error;
    });
    if (!replacement) {
      // The same save may have arrived before and be the change that was found.
      const savedDocumentId = await findDocumentByStoragePath({
        workspaceId: parsed.data.workspaceId,
        storagePath: storagePaths.storagePath,
      });
      if (savedDocumentId === parsed.data.documentId) {
        return NextResponse.json({
          document: { id: savedDocumentId },
          createdVersionId: null,
          pruned: { count: 0, ids: [] },
        });
      }
      const { status, code, error } = REDACTION_SOURCE_CHANGED;
      return NextResponse.json({ error, code }, { status });
    }

    const { previousStoragePath, ...responseBody } = replacement;
    await recordDocumentFileChange(
      {
        kind: isRedaction ? "redacted" : "replaced",
        workspaceId: parsed.data.workspaceId,
        documentId: parsed.data.documentId,
        dataRoomId: parsed.data.uploaded.dataRoomId ?? null,
        previousStoragePath,
        storagePath: storagePaths.storagePath,
        actor: { type: "member", userId: user.id },
      },
      { runAfterResponse: after },
    );

    return NextResponse.json(responseBody);
  } catch (error) {
    if (isDocumentVersioningError(error) && error.code === "unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (error instanceof Error && error.name === "STORAGE_QUOTA_EXCEEDED") {
      return NextResponse.json(
        {
          error:
            "Replacing this file would exceed your included storage limit.",
          code: "STORAGE_LIMIT_EXCEEDED",
        },
        { status: 409 },
      );
    }
    if (error instanceof Error && error.name === "FREE_PLAN_PDF_ONLY") {
      return NextResponse.json(
        {
          error: error.message,
          code: "FREE_PLAN_PDF_ONLY",
        },
        { status: 403 },
      );
    }
    if (error instanceof VersioningPreMutationConflictError) {
      return NextResponse.json(
        {
          error: "This document is currently being deleted.",
          code: "DOCUMENT_DELETION_IN_PROGRESS",
        },
        { status: 409 },
      );
    }
    if (isDocumentVersioningError(error) && error.code === "document_moved") {
      return NextResponse.json(
        {
          error: "The file to replace is no longer in this folder.",
          code: "REPLACEMENT_MOVED",
        },
        { status: 409 },
      );
    }
    if (
      isDocumentVersioningError(error) &&
      (error.code === "document_not_found" ||
        error.code === "document_scope_mismatch")
    ) {
      console.error("[documents.versioning.replace] not found/mismatch", {
        message: error.message,
      });
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    console.error("[documents.versioning.replace] unexpected error", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
