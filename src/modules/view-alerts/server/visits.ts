import { createHash } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { getViewAlertQuietMs } from "../viewAlertPolicy";

const MAX_SESSION_ID_LENGTH = 128;

/**
 * The only viewer identity a visit keeps: the sha256 hex of the analytics
 * viewer key (the normalized email when the link collects it, otherwise the
 * anonymous viewer id). Never an IP address.
 */
export const hashViewerKey = (viewerKey: string): string =>
  createHash("sha256").update(viewerKey).digest("hex");

/**
 * Records one non-bot event of a visit (a link plus the event's session id).
 * The first event of a visit on a link with email notifications on queues the
 * visit's alert, due one quiet period later. An event without a usable
 * session id is not part of any visit and is ignored.
 */
export async function recordVisitActivity(input: {
  workspaceId: string;
  linkId: string;
  resourceType: "document" | "data_room";
  sessionId: string;
  viewerKeyHash: string;
  /** Null unless the link collects viewer emails. */
  viewerEmail: string | null;
  /** The file this event was for, when it was for one. */
  documentId: string | null;
  durationMs: number;
  at: Date;
}): Promise<void> {
  const sessionId = input.sessionId.trim();
  if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH) {
    return;
  }

  const supabase = createSupabaseServiceClient();
  const alertDueAt = new Date(input.at.getTime() + getViewAlertQuietMs());
  const { error } = await supabase.rpc("record_link_visit_activity", {
    p_workspace_id: input.workspaceId,
    p_link_id: input.linkId,
    p_resource_type: input.resourceType,
    p_session_id: sessionId,
    p_viewer_key_hash: input.viewerKeyHash,
    p_duration_ms: Math.max(0, Math.round(input.durationMs)),
    p_at: input.at.toISOString(),
    p_alert_due_at: alertDueAt.toISOString(),
    p_viewer_email: input.viewerEmail ?? undefined,
    p_document_id: input.documentId ?? undefined,
  });
  if (error) {
    throw error;
  }
}
