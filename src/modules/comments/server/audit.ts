import { recordServerAuditEvent, type AuditActor } from "@/server/audit";
import type { Json } from "@/types/generated/supabase";

type CommentAuditEventType =
  | "comment_thread_created"
  | "comment_reply_sent"
  | "comment_thread_resolved"
  | "comment_thread_unresolved";

type CommentAuditActor =
  | {
      actorType: "viewer";
      actorEmail: string;
      actorUserId?: null;
      actorName?: string | null;
    }
  | {
      actorType: "workspace_member";
      actorEmail: string;
      actorUserId: string;
      actorName?: string | null;
    };

const toPreview = (value: string | null | undefined, maxChars: number) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
};

// A link viewer is recorded as `viewer` with the non-secret reference
// `link:<linkId>`; the email stays in actor_email as before. A signed-in
// workspace member is recorded as `member` with their user id.
const toAuditActor = (actor: CommentAuditActor, linkId: string): AuditActor =>
  actor.actorType === "workspace_member"
    ? { type: "member", userId: actor.actorUserId }
    : { type: "viewer", linkId };

export const recordCommentAuditEvent = async (args: {
  workspaceId: string;
  documentId: string;
  dataRoomId: string | null;
  linkId: string;
  threadId: string;
  messageId?: string | null;
  pageNumber?: number | null;
  quote?: string | null;
  bodyPreview?: string | null;
  eventType: CommentAuditEventType;
  actor: CommentAuditActor;
}): Promise<void> => {
  const resourceType =
    args.eventType === "comment_reply_sent"
      ? "comment_messages"
      : "comment_threads";
  const resourceId =
    args.eventType === "comment_reply_sent"
      ? (args.messageId ?? null)
      : args.threadId;

  // `actor_type` in the metadata is kept for entries read by older versions.
  const metadata: { [key: string]: Json | undefined } = {
    actor_type: args.actor.actorType,
    link_id: args.linkId,
    thread_id: args.threadId,
    ...(args.messageId ? { message_id: args.messageId } : {}),
    ...(typeof args.pageNumber === "number"
      ? { page_number: args.pageNumber }
      : {}),
    ...(args.quote ? { quote: toPreview(args.quote, 280) } : {}),
    ...(args.bodyPreview
      ? { body_preview: toPreview(args.bodyPreview, 280) }
      : {}),
  };

  const result = await recordServerAuditEvent({
    workspaceId: args.workspaceId,
    actor: toAuditActor(args.actor, args.linkId),
    actorDisplay: {
      name: args.actor.actorName ?? null,
      email: args.actor.actorEmail,
    },
    eventType: args.eventType,
    resourceType,
    resourceId,
    dataRoomId: args.dataRoomId,
    documentId: args.documentId,
    metadata,
  });

  if (!result.ok) {
    console.error("[Comments][audit] Failed to record audit event", {
      eventType: args.eventType,
      workspaceId: args.workspaceId,
      documentId: args.documentId,
      linkId: args.linkId,
      threadId: args.threadId,
      messageId: args.messageId ?? null,
      error: result.error,
    });
  }
};
