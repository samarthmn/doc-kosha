import "server-only";

import type { ExtensionDocumentVersionsHost } from "@dockosha/extension-api";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { computeVersionRef } from "@/modules/documents/server/versionRef";
import {
  serviceInvalidInput,
  serviceOk,
  serviceServerError,
} from "@/server/serviceCaller";

/** Most documents one call may ask about. */
const MAX_DOCUMENTS = 1_000;
/** Ids in one request: they travel in its address. */
const IDS_PER_READ = 100;

const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());

const inputSchema = z.object({
  workspaceId: uuidSchema,
  documentIds: z.array(uuidSchema).max(MAX_DOCUMENTS),
});

const inChunks = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
};

/**
 * The current versions of documents the add-on holds derived data of. Any
 * read that fails fails the whole call: a document missing from a partial
 * answer would look deleted, and its data would be thrown away.
 */
export const readCurrentDocumentVersions: ExtensionDocumentVersionsHost["current"] =
  async (input) => {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) {
      return serviceInvalidInput(
        `Name a workspace and at most ${MAX_DOCUMENTS} documents.`,
      );
    }
    const { workspaceId } = parsed.data;
    const documentIds = [...new Set(parsed.data.documentIds)];
    const supabase = createSupabaseServiceClient();
    const failed = (step: string, error: unknown) => {
      console.error("[extensions] current versions could not be read", {
        step,
        error,
      });
      return serviceServerError("The current versions could not be read.");
    };

    const workspace = await supabase
      .from("workspaces")
      .select("id")
      .eq("id", workspaceId)
      .maybeSingle();
    if (workspace.error) return failed("workspace", workspace.error);
    if (!workspace.data) {
      return serviceOk({ workspaceExists: false, documents: [] });
    }

    const documents: { documentId: string; versionRef: string }[] = [];
    for (const ids of inChunks(documentIds, IDS_PER_READ)) {
      const [rows, claims] = await Promise.all([
        supabase
          .from("documents")
          .select("id, storage_path")
          .eq("workspace_id", workspaceId)
          .in("id", ids),
        supabase
          .from("document_deletion_claims")
          .select("document_ids")
          .eq("workspace_id", workspaceId)
          .eq("status", "active")
          .overlaps("document_ids", ids),
      ]);
      if (rows.error) return failed("documents", rows.error);
      if (claims.error) return failed("deletions", claims.error);
      const beingDeleted = new Set(
        claims.data.flatMap((claim) => claim.document_ids ?? []),
      );
      for (const row of rows.data) {
        if (!row.storage_path || beingDeleted.has(row.id)) continue;
        documents.push({
          documentId: row.id,
          versionRef: computeVersionRef({
            workspaceId,
            documentId: row.id,
            storagePath: row.storage_path,
          }),
        });
      }
    }
    return serviceOk({ workspaceExists: true, documents });
  };
