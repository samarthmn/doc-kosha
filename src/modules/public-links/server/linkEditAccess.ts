import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Tables } from "@/types/generated/supabase";

/**
 * Whether the signed-in person may edit everything the link names: its
 * document (by the document's own rule, so a room's document needs edit
 * rights on the room) and its data room. `memberClient` holds the person's
 * session. A check that fails counts as no.
 */
export const canEditLinkTarget = async (
  memberClient: Pick<SupabaseClient<Database>, "rpc">,
  link: Pick<Tables<"links">, "workspace_id" | "document_id" | "data_room_id">,
): Promise<boolean> => {
  if (!link.document_id && !link.data_room_id) return false;
  if (link.document_id) {
    const { data, error } = await memberClient.rpc("can_edit_document", {
      ws: link.workspace_id,
      doc_id: link.document_id,
    });
    if (error || !data) return false;
  }
  if (link.data_room_id) {
    const { data, error } = await memberClient.rpc("can_edit_data_room", {
      ws: link.workspace_id,
      room_id: link.data_room_id,
    });
    if (error || !data) return false;
  }
  return true;
};
