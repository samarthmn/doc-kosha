import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  ExtensionActor,
  ExtensionHookPayloads,
} from "@dockosha/extension-api";

import { runExtensionHook } from "@/extensions/server";
import {
  invalidateDocumentDerivedContent,
  requestDerivedContentCleanup,
} from "@/modules/documents/server/derivedContent";
import { computeVersionRef } from "@/modules/documents/server/versionRef";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { auditActorJson, type AuditActorDisplay } from "@/server/audit";
import type { Json } from "@/types/generated/supabase";

// What Core does after a document's content or access changes (Pre-AI item
// 18): stale derived content stops being served, its rows and blobs are
// cleaned up for that workspace only, and the add-on hears about it through
// the version-2 hooks `document.replaced`, `document.redacted`,
// `document.deleted` and `access.changed`.
//
// Stale content is blocked before anything here runs: the database trigger
// on `documents` invalidates derived rows in the same transaction as a
// replacement, reconversion or deletion, and every derived read checks the
// caller's access and the current version at that moment. These functions
// add the explicit invalidation, the cleanup job and the hooks. They never
// throw; hooks and cleanup run after the response when `runAfterResponse`
// is given (pass Next's `after`), so a slow add-on never delays the app.

export type RunAfterResponse = (task: () => Promise<void>) => void;

const runLater = (
  runAfterResponse: RunAfterResponse | undefined,
  task: () => Promise<void>,
): void => {
  const guarded = async () => {
    try {
      await task();
    } catch (error) {
      console.error("[documents.lifecycle] follow-up failed", { error });
    }
  };
  if (runAfterResponse) {
    runAfterResponse(guarded);
    return;
  }
  void guarded();
};

// `record_document_file_audit` (20261223100000_audit_file_and_room_changes.sql)
// through a narrow local schema, like the other service functions.
type FileAuditDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      record_document_file_audit: {
        Args: {
          p_workspace_id: string;
          p_document_id: string;
          p_change: string;
          p_actor: Json;
        };
        Returns: boolean;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const fileAuditClient = (): SupabaseClient<FileAuditDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<FileAuditDatabase>;

export type DocumentFileChange = {
  /**
   * `redacted` when a redacted file replaced the current one, `restored` when
   * an earlier version became current again. The add-on hears a restore as
   * `document.replaced`; the audit log names each.
   */
  kind: "replaced" | "redacted" | "restored";
  workspaceId: string;
  documentId: string;
  dataRoomId: string | null;
  /** The current file before the change; null when unknown. */
  previousStoragePath: string | null;
  /** The document's current file now. */
  storagePath: string;
  actor: ExtensionActor;
  /** The name an audit entry shows for an API key. */
  actorDisplay?: AuditActorDisplay;
};

/** The owner's audit log entry for a new file. Never throws. */
const recordFileChangeAudit = async (
  change: DocumentFileChange,
): Promise<void> => {
  try {
    const { data, error } = await fileAuditClient().rpc(
      "record_document_file_audit",
      {
        p_workspace_id: change.workspaceId,
        p_document_id: change.documentId,
        p_change: change.kind,
        p_actor: auditActorJson(change.actor, change.actorDisplay),
      },
    );
    if (error || data !== true) {
      console.error("[documents.lifecycle] audit entry not recorded", {
        documentId: change.documentId,
        kind: change.kind,
        error,
      });
    }
  } catch (error) {
    console.error("[documents.lifecycle] audit entry not recorded", {
      documentId: change.documentId,
      kind: change.kind,
      error,
    });
  }
};

/**
 * After a replacement, redaction-replace or restore: records the audit entry,
 * invalidates the document's derived content, schedules the workspace's cleanup, and fires
 * `document.replaced` or `document.redacted` with the previous and new
 * version references.
 */
export const recordDocumentFileChange = async (
  change: DocumentFileChange,
  options: { runAfterResponse?: RunAfterResponse } = {},
): Promise<void> => {
  try {
    const versionRef = computeVersionRef({
      workspaceId: change.workspaceId,
      documentId: change.documentId,
      storagePath: change.storagePath,
    });
    const previousVersionRef = change.previousStoragePath
      ? computeVersionRef({
          workspaceId: change.workspaceId,
          documentId: change.documentId,
          storagePath: change.previousStoragePath,
        })
      : null;
    if (previousVersionRef === versionRef) return;

    await recordFileChangeAudit(change);

    // The trigger already invalidated other versions' rows; this also drops
    // anything stored for the new reference before (a restored version).
    await invalidateDocumentDerivedContent({
      workspaceId: change.workspaceId,
      documentId: change.documentId,
      reason: "replaced",
    });

    const payload: ExtensionHookPayloads["document.replaced"] = {
      workspaceId: change.workspaceId,
      documentId: change.documentId,
      dataRoomId: change.dataRoomId,
      previousVersionRef,
      versionRef,
      actor: change.actor,
    };
    runLater(options.runAfterResponse, async () => {
      await requestDerivedContentCleanup(change.workspaceId);
      if (change.kind === "redacted") {
        await runExtensionHook("document.redacted", payload);
      } else {
        await runExtensionHook("document.replaced", payload);
      }
    });
  } catch (error) {
    console.error("[documents.lifecycle] file change not recorded", {
      error,
    });
  }
};

/**
 * After documents were deleted: schedules the workspace's cleanup (their
 * rows were invalidated by the deletion itself) and fires
 * `document.deleted` once per document.
 */
export const recordDocumentsDeleted = (
  params: {
    workspaceId: string;
    documents: ReadonlyArray<{ documentId: string; dataRoomId: string | null }>;
    actor: ExtensionActor;
  },
  options: { runAfterResponse?: RunAfterResponse } = {},
): void => {
  const documents = [...params.documents];
  runLater(options.runAfterResponse, async () => {
    await requestDerivedContentCleanup(params.workspaceId);
    for (const document of documents) {
      await runExtensionHook("document.deleted", {
        workspaceId: params.workspaceId,
        documentId: document.documentId,
        dataRoomId: document.dataRoomId,
        actor: params.actor,
      });
    }
  });
};

/**
 * After members' access changed: fires `access.changed`. Derived content is
 * not deleted, since it stays valid for those who still have access; every
 * read checks the caller's access at that moment and a derived URL lives
 * at most DERIVED_CONTENT_URL_TTL_SECONDS. For a single document's access,
 * its derived rows are invalidated as well.
 */
export const recordAccessChanged = (
  payload: ExtensionHookPayloads["access.changed"],
  options: { runAfterResponse?: RunAfterResponse } = {},
): void => {
  runLater(options.runAfterResponse, async () => {
    if (payload.scope.kind === "document") {
      await invalidateDocumentDerivedContent({
        workspaceId: payload.workspaceId,
        documentId: payload.scope.documentId,
        reason: "requested",
      });
    }
    await runExtensionHook("access.changed", payload);
  });
};
