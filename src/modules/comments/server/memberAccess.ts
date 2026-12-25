import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Tables } from "@/types/generated/supabase";

/**
 * Whether the signed-in member may open the document. `memberClient` must be
 * their own session: row-level security returns the document only then.
 */
export const canOpenDocument = async (
  memberClient: SupabaseClient<Database>,
  document: { workspaceId: string; documentId: string },
): Promise<boolean> => {
  const { data, error } = await memberClient
    .from("documents")
    .select("id")
    .eq("id", document.documentId)
    .eq("workspace_id", document.workspaceId)
    .maybeSingle();
  if (error) {
    console.error("[comments] document access check failed", {
      documentId: document.documentId,
      error,
    });
    return false;
  }
  return Boolean(data);
};

/**
 * A comment thread the signed-in member may read, answer and resolve: one on
 * a document they may open. Null for any other, the same as a missing one.
 */
export const loadThreadForMember = async (params: {
  memberClient: SupabaseClient<Database>;
  serviceClient: SupabaseClient<Database>;
  threadId: string;
}): Promise<Tables<"comment_threads"> | null> => {
  const { data: thread, error } = await params.serviceClient
    .from("comment_threads")
    .select("*")
    .eq("id", params.threadId)
    .maybeSingle();
  if (error || !thread) return null;

  const mayOpen = await canOpenDocument(params.memberClient, {
    workspaceId: thread.workspace_id,
    documentId: thread.document_id,
  });
  return mayOpen ? thread : null;
};
