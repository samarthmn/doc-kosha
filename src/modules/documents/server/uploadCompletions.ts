import "server-only";

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";

/**
 * Completion keys for server-finished uploads, keyed by storage path
 * (`supabase/migrations/20261218100500_upload_finish.sql`). The generated
 * database types are regenerated once at integration, so this module reads
 * the table through this narrow local schema. Service role only.
 */

type UploadCompletionKind = "insert" | "replace";
type UploadCompletionStatus = "pending" | "completed";

type UploadCompletionRow = {
  storage_path: string;
  workspace_id: string;
  user_id: string;
  kind: UploadCompletionKind;
  status: UploadCompletionStatus;
  document_id: string | null;
  claim_token: string;
  claimed_at: string;
  completed_at: string | null;
};

type UploadCompletionsDatabase = {
  public: {
    Tables: {
      upload_completions: {
        Row: UploadCompletionRow;
        Insert: Omit<
          UploadCompletionRow,
          "status" | "document_id" | "claimed_at" | "completed_at"
        > & {
          status?: UploadCompletionStatus;
          document_id?: string | null;
          claimed_at?: string;
          completed_at?: string | null;
        };
        Update: Partial<UploadCompletionRow>;
        Relationships: [];
      };
      documents: {
        Row: {
          id: string;
          workspace_id: string;
          storage_path: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      document_versions: {
        Row: {
          id: string;
          workspace_id: string;
          storage_path: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: Record<string, never>;
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const completionsClient = (): SupabaseClient<UploadCompletionsDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<UploadCompletionsDatabase>;

/**
 * A pending claim older than this is treated as abandoned (the finishing
 * request crashed or timed out) and may be taken over by a repeat.
 */
const STALE_CLAIM_MS = 5 * 60 * 1000;

export type UploadCompletionClaim =
  | { kind: "claimed"; claimToken: string }
  | { kind: "completed"; documentId: string | null }
  | { kind: "busy" };

const readCompletion = async (
  storagePath: string,
): Promise<UploadCompletionRow | null> => {
  const { data, error } = await completionsClient()
    .from("upload_completions")
    .select(
      "storage_path, workspace_id, user_id, kind, status, document_id, claim_token, claimed_at, completed_at",
    )
    .eq("storage_path", storagePath)
    .maybeSingle();
  if (error) throw error;
  return (data as UploadCompletionRow | null) ?? null;
};

/**
 * Claims the completion key for a storage path. Exactly one caller gets
 * `claimed`; a finished key answers `completed` with its document; a fresh
 * claim held by another request answers `busy`.
 */
export const claimUploadCompletion = async (params: {
  storagePath: string;
  workspaceId: string;
  userId: string;
  kind: UploadCompletionKind;
}): Promise<UploadCompletionClaim> => {
  const client = completionsClient();
  const claimToken = randomUUID();

  const { data: inserted, error: insertError } = await client
    .from("upload_completions")
    .upsert(
      {
        storage_path: params.storagePath,
        workspace_id: params.workspaceId,
        user_id: params.userId,
        kind: params.kind,
        status: "pending",
        claim_token: claimToken,
      },
      { onConflict: "storage_path", ignoreDuplicates: true },
    )
    .select("storage_path");
  if (insertError) throw insertError;
  if (inserted && inserted.length > 0) return { kind: "claimed", claimToken };

  const existing = await readCompletion(params.storagePath);
  if (!existing) return { kind: "busy" };
  if (existing.workspace_id !== params.workspaceId) return { kind: "busy" };
  if (existing.status === "completed") {
    return { kind: "completed", documentId: existing.document_id };
  }

  const claimedAt = Date.parse(existing.claimed_at);
  if (Number.isFinite(claimedAt) && Date.now() - claimedAt < STALE_CLAIM_MS) {
    return { kind: "busy" };
  }

  // Take over an abandoned claim. The token guard makes the takeover itself
  // single-winner.
  const { data: takenOver, error: takeoverError } = await client
    .from("upload_completions")
    .update({
      claim_token: claimToken,
      claimed_at: new Date().toISOString(),
      user_id: params.userId,
      kind: params.kind,
    })
    .eq("storage_path", params.storagePath)
    .eq("status", "pending")
    .eq("claim_token", existing.claim_token)
    .select("storage_path");
  if (takeoverError) throw takeoverError;
  return takenOver && takenOver.length > 0
    ? { kind: "claimed", claimToken }
    : { kind: "busy" };
};

/** Marks a claimed key completed with its document. */
export const completeUploadCompletion = async (params: {
  storagePath: string;
  claimToken: string;
  documentId: string;
}): Promise<void> => {
  const { error } = await completionsClient()
    .from("upload_completions")
    .update({
      status: "completed",
      document_id: params.documentId,
      completed_at: new Date().toISOString(),
    })
    .eq("storage_path", params.storagePath)
    .eq("claim_token", params.claimToken);
  if (error) throw error;
};

/** Gives a claimed key back after a refused or failed finish. */
export const releaseUploadCompletion = async (params: {
  storagePath: string;
  claimToken: string;
}): Promise<void> => {
  const { error } = await completionsClient()
    .from("upload_completions")
    .delete()
    .eq("storage_path", params.storagePath)
    .eq("claim_token", params.claimToken)
    .eq("status", "pending");
  if (error) throw error;
};

/**
 * The document that already uses this storage path as its current file, if
 * any (service role, so a crashed earlier finish is found even when the
 * completion key was never marked).
 */
export const findDocumentByStoragePath = async (params: {
  workspaceId: string;
  storagePath: string;
}): Promise<string | null> => {
  const { data, error } = await completionsClient()
    .from("documents")
    .select("id")
    .eq("workspace_id", params.workspaceId)
    .eq("storage_path", params.storagePath)
    .limit(1);
  if (error) throw error;
  return data?.[0]?.id ?? null;
};

/**
 * True when a document or an archived version points at this storage path.
 * A refused upload is deleted only when nothing references it.
 */
export const isStoragePathReferenced = async (params: {
  workspaceId: string;
  storagePath: string;
}): Promise<boolean> => {
  const client = completionsClient();
  const [documents, versions] = await Promise.all([
    client
      .from("documents")
      .select("id")
      .eq("workspace_id", params.workspaceId)
      .eq("storage_path", params.storagePath)
      .limit(1),
    client
      .from("document_versions")
      .select("id")
      .eq("workspace_id", params.workspaceId)
      .eq("storage_path", params.storagePath)
      .limit(1),
  ]);
  if (documents.error) throw documents.error;
  if (versions.error) throw versions.error;
  return (documents.data?.length ?? 0) > 0 || (versions.data?.length ?? 0) > 0;
};
