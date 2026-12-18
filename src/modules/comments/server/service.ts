import { createHmac, createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { normalizeViewerEmail } from "@/server/linkAllowlist";
import { serverEnv } from "@/lib/env";
import {
  readThreadVisibility,
  type CommentThreadVisibilityColumns,
  type CommentsVisibility,
} from "@/lib/commentsVisibility";
import type { Json, Tables, TablesInsert } from "@/types/generated/supabase";
import type { CommentAnchor } from "./schemas";
import { recordCommentAuditEvent } from "./audit";
import { notifyWorkspaceOwnersOfViewerComment } from "./notifications";
import {
  ensureCommentsAccess,
  loadCommentLinkDocumentId,
  type CommentsAccessContext,
} from "./access";
import { CommentsApiError, messageNotFound, threadNotFound } from "./errors";
import { viewerThreadFilter } from "./party";

export { CommentsApiError } from "./errors";

/**
 * The six public comment operations. Each runs the link's gates first
 * (`ensureCommentsAccess`: the shared decision or the legacy gates, variant
 * (a) on both), then reads or writes only what this viewer may see:
 *
 * - Shared threads: everyone on the link, as before.
 * - Private threads: only the party that started them (verified email on
 *   this link, `party_key`) and the team. A team-started private thread has
 *   no party and is team-only. An unverified viewer sees no private thread.
 * - A thread keeps the mode it was created in. A thread the viewer may not
 *   see answers exactly like one that does not exist.
 */

type ThreadRow = Tables<"comment_threads"> & CommentThreadVisibilityColumns;
type MessageRow = Tables<"comment_messages">;

type AuthorContext = {
  authorType: "verified_email";
  authorKey: string;
  authorEmail: string;
  authorColor: string;
};

const COMMENT_COLOR_TOKENS = [
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
] as const;

const toAnchorJson = (anchor: CommentAnchor): Json =>
  ({
    rects: anchor.rects.map((rect) => ({
      x: Number(rect.x.toFixed(6)),
      y: Number(rect.y.toFixed(6)),
      w: Number(rect.w.toFixed(6)),
      h: Number(rect.h.toFixed(6)),
    })),
    ...(anchor.quote ? { quote: anchor.quote } : {}),
  }) as Json;

const toCommentAnchor = (value: Json): CommentAnchor => {
  const parsed =
    value && typeof value === "object" && !Array.isArray(value) ? value : null;
  const rectsRaw = parsed && "rects" in parsed ? parsed.rects : null;

  if (!Array.isArray(rectsRaw)) {
    return { rects: [] };
  }

  const rects = rectsRaw
    .map((rect) => {
      if (!rect || typeof rect !== "object" || Array.isArray(rect)) {
        return null;
      }
      const row = rect as {
        x?: unknown;
        y?: unknown;
        w?: unknown;
        h?: unknown;
      };
      if (
        typeof row.x !== "number" ||
        typeof row.y !== "number" ||
        typeof row.w !== "number" ||
        typeof row.h !== "number"
      ) {
        return null;
      }
      return {
        x: row.x,
        y: row.y,
        w: row.w,
        h: row.h,
      };
    })
    .filter((rect): rect is { x: number; y: number; w: number; h: number } =>
      Boolean(rect),
    );

  const quote =
    parsed && "quote" in parsed && typeof parsed.quote === "string"
      ? parsed.quote
      : undefined;

  return { rects, ...(quote ? { quote } : {}) };
};

const toAuthorColor = (authorKey: string): string => {
  const digest = createHash("sha256").update(authorKey).digest("hex");
  const index = parseInt(digest.slice(0, 8), 16) % COMMENT_COLOR_TOKENS.length;
  return COMMENT_COLOR_TOKENS[index];
};

const toVerifiedAuthorKey = (email: string): string => {
  // Prefer a dedicated secret for deterministic comment-author hashing, but
  // fall back to COOKIE_SECRET so local dev / e2e doesn’t break when the
  // dedicated secret isn’t set.
  const secret = serverEnv.COMMENTS_AUTHOR_SECRET ?? serverEnv.COOKIE_SECRET;
  const hash = createHmac("sha256", secret)
    .update(normalizeViewerEmail(email))
    .digest("hex");
  return `email:${hash}`;
};

const resolveAuthorContext = (
  context: CommentsAccessContext,
  options: { requireForWrite: boolean },
): AuthorContext | null => {
  if (!context.verifiedEmail) {
    if (options.requireForWrite) {
      throw new CommentsApiError(
        401,
        "COMMENT_EMAIL_VERIFICATION_REQUIRED",
        "Email verification required before commenting",
      );
    }
    return null;
  }

  const authorKey = toVerifiedAuthorKey(context.verifiedEmail);
  return {
    authorType: "verified_email",
    authorKey,
    authorEmail: context.verifiedEmail,
    authorColor: toAuthorColor(authorKey),
  };
};

const requireAuthor = (context: CommentsAccessContext): AuthorContext => {
  const author = resolveAuthorContext(context, { requireForWrite: true });
  if (!author) {
    throw new CommentsApiError(
      401,
      "COMMENT_EMAIL_VERIFICATION_REQUIRED",
      "Email verification required before commenting",
    );
  }
  return author;
};

const maskEmailForPublic = (email: string): string => {
  const normalized = email.trim().toLowerCase();
  const [local, domain] = normalized.split("@");
  if (!local || !domain) return "Viewer";
  const first = local.slice(0, 1);
  return `${first}***@${domain}`;
};

const mapThread = (thread: ThreadRow) => ({
  id: thread.id,
  page_number: thread.page_number,
  anchor: toCommentAnchor(thread.anchor),
  state: thread.state,
  resolved_at: thread.resolved_at,
  created_at: thread.created_at,
  updated_at: thread.updated_at,
  visibility: readThreadVisibility(thread),
});

const mapThreadSummary = (
  thread: ThreadRow,
  messageMeta: { messageCount: number; lastMessagePreview: string | null },
) => ({
  ...mapThread(thread),
  message_count: messageMeta.messageCount,
  last_message_preview: messageMeta.lastMessagePreview,
});

const mapMessage = (
  message: MessageRow,
  currentAuthorKey: string | null,
  fallbackIsMe = false,
) => ({
  id: message.id,
  body:
    (message as unknown as { state?: string }).state === "deleted"
      ? "[deleted]"
      : message.body,
  state: (message as unknown as { state?: string }).state ?? "active",
  author_label: (() => {
    const isMe =
      fallbackIsMe ||
      (currentAuthorKey ? message.author_key === currentAuthorKey : false);
    const authorEmail = (message as unknown as { author_email?: string | null })
      .author_email;
    if (typeof authorEmail === "string" && authorEmail.trim()) {
      return isMe ? authorEmail : maskEmailForPublic(authorEmail);
    }
    return message.author_label;
  })(),
  author_color: message.author_color,
  created_at: message.created_at,
  is_me:
    fallbackIsMe ||
    (currentAuthorKey ? message.author_key === currentAuthorKey : false),
});

/**
 * The thread, if this viewer may see it on this link: same link, the link's
 * document, and shared or the viewer's own private thread. Otherwise the
 * "not found" answer, whether the thread exists or not.
 */
const getVisibleThread = async (
  access: CommentsAccessContext,
  threadId: string,
  notFound: () => CommentsApiError = threadNotFound,
): Promise<ThreadRow> => {
  const supabase = createSupabaseServiceClient();
  const { data, error } = await supabase
    .from("comment_threads")
    .select("*")
    .eq("id", threadId)
    .eq("link_id", access.link.id)
    .eq("document_id", access.documentId)
    .or(viewerThreadFilter(access.partyKey))
    .maybeSingle();

  if (error) {
    throw new CommentsApiError(
      500,
      "COMMENTS_THREAD_LOOKUP_FAILED",
      error.message,
    );
  }

  if (!data) {
    throw notFound();
  }

  return data as ThreadRow;
};

/** Gates for an operation that names only a thread or comment id. */
const ensureLinkCommentsAccess = async (
  req: NextRequest,
  operation:
    "comments.read" | "comments.reply" | "comments.resolve" | "comments.delete",
  linkId: string,
): Promise<CommentsAccessContext> => {
  const documentId = await loadCommentLinkDocumentId(linkId);
  return ensureCommentsAccess(req, operation, { linkId, documentId });
};

export const listCommentThreads = async (
  req: NextRequest,
  params: { linkId: string; documentId: string },
): Promise<{
  threads: ReturnType<typeof mapThreadSummary>[];
  visibility: CommentsVisibility;
}> => {
  const access = await ensureCommentsAccess(req, "comments.list", params);
  const supabase = createSupabaseServiceClient();

  const { data: rawThreads, error: threadsError } = await supabase
    .from("comment_threads")
    .select("*")
    .eq("link_id", params.linkId)
    .eq("document_id", params.documentId)
    .or(viewerThreadFilter(access.partyKey))
    .order("updated_at", { ascending: false });

  if (threadsError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_THREADS_LIST_FAILED",
      threadsError.message,
    );
  }

  const threads = (rawThreads ?? []) as ThreadRow[];
  if (threads.length === 0) {
    return { threads: [], visibility: access.commentsVisibility };
  }

  const threadIds = threads.map((thread) => thread.id);
  const { data: messageRows, error: messageError } = await supabase
    .from("comment_messages")
    .select("id, thread_id, body, created_at, state")
    .in("thread_id", threadIds)
    .order("created_at", { ascending: false });

  if (messageError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_THREADS_LIST_FAILED",
      messageError.message,
    );
  }

  const metaByThread = new Map<
    string,
    {
      messageCount: number;
      lastMessagePreview: string | null;
    }
  >();

  for (const threadId of threadIds) {
    metaByThread.set(threadId, { messageCount: 0, lastMessagePreview: null });
  }

  for (const message of messageRows ?? []) {
    const current = metaByThread.get(message.thread_id);
    if (!current) continue;
    if ((message as unknown as { state?: string }).state === "deleted") {
      continue;
    }
    const nextCount = current.messageCount + 1;
    const preview =
      current.lastMessagePreview ??
      (typeof message.body === "string" ? message.body.slice(0, 180) : null);
    metaByThread.set(message.thread_id, {
      messageCount: nextCount,
      lastMessagePreview: preview,
    });
  }

  return {
    threads: threads.map((thread) =>
      mapThreadSummary(
        thread,
        metaByThread.get(thread.id) ?? {
          messageCount: 0,
          lastMessagePreview: null,
        },
      ),
    ),
    visibility: access.commentsVisibility,
  };
};

export const getCommentThread = async (
  req: NextRequest,
  params: { linkId: string; threadId: string },
) => {
  const access = await ensureLinkCommentsAccess(
    req,
    "comments.read",
    params.linkId,
  );
  const thread = await getVisibleThread(access, params.threadId);
  const currentAuthor = resolveAuthorContext(access, {
    requireForWrite: false,
  });

  const supabase = createSupabaseServiceClient();
  const { data: messages, error: messagesError } = await supabase
    .from("comment_messages")
    .select("*")
    .eq("thread_id", thread.id)
    .order("created_at", { ascending: true });

  if (messagesError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_THREAD_FETCH_FAILED",
      messagesError.message,
    );
  }

  return {
    thread: mapThread(thread),
    messages: (messages ?? []).map((message) =>
      mapMessage(message, currentAuthor?.authorKey ?? null),
    ),
  };
};

export const createCommentThread = async (
  req: NextRequest,
  params: {
    linkId: string;
    documentId: string;
    pageNumber: number;
    anchor: CommentAnchor;
    body: string;
  },
) => {
  const access = await ensureCommentsAccess(req, "comments.create", {
    linkId: params.linkId,
    documentId: params.documentId,
  });
  const author = requireAuthor(access);

  // The thread takes the link's mode now and keeps it. A private thread
  // belongs to this viewer's party on this link.
  const isPrivate = access.commentsVisibility === "private";
  if (isPrivate && !access.partyKey) {
    throw new CommentsApiError(
      401,
      "COMMENT_EMAIL_VERIFICATION_REQUIRED",
      "Email verification required before commenting",
    );
  }
  const threadInsert: TablesInsert<"comment_threads"> &
    CommentThreadVisibilityColumns = {
    workspace_id: access.link.workspace_id,
    link_id: params.linkId,
    document_id: params.documentId,
    page_number: params.pageNumber,
    anchor: toAnchorJson(params.anchor),
    state: "open",
    resolved_at: null,
    visibility: isPrivate ? "private" : "shared",
    party_key: isPrivate ? access.partyKey : null,
  };

  const supabase = createSupabaseServiceClient();
  const { data: rawThread, error: threadError } = await supabase
    .from("comment_threads")
    // Widened to the generated type until it is regenerated with the Sprint 3
    // columns; the object still carries visibility and party_key.
    .insert(threadInsert as TablesInsert<"comment_threads">)
    .select("*")
    .single();

  if (threadError || !rawThread) {
    throw new CommentsApiError(
      500,
      "COMMENTS_THREAD_CREATE_FAILED",
      threadError?.message ?? "Failed to create comment thread",
    );
  }
  const thread = rawThread as ThreadRow;

  const { data: message, error: messageError } = await supabase
    .from("comment_messages")
    .insert({
      workspace_id: access.link.workspace_id,
      link_id: params.linkId,
      thread_id: thread.id,
      body: params.body.trim(),
      author_type: author.authorType,
      author_key: author.authorKey,
      author_label: author.authorEmail,
      author_email: author.authorEmail,
      author_color: author.authorColor,
    })
    .select("*")
    .single();

  if (messageError || !message) {
    const { error: cleanupError } = await supabase
      .from("comment_threads")
      .delete()
      .eq("id", thread.id);
    if (cleanupError) {
      console.error("[Comments] Failed to cleanup orphan thread", cleanupError);
    }
    throw new CommentsApiError(
      500,
      "COMMENTS_MESSAGE_CREATE_FAILED",
      messageError?.message ?? "Failed to create comment",
    );
  }

  void recordCommentAuditEvent({
    workspaceId: access.link.workspace_id,
    documentId: access.documentId,
    dataRoomId: access.link.data_room_id ?? null,
    linkId: params.linkId,
    threadId: thread.id,
    messageId: message.id,
    pageNumber: thread.page_number,
    quote: params.anchor.quote ?? null,
    bodyPreview: params.body.trim(),
    eventType: "comment_thread_created",
    actor: {
      actorType: "viewer",
      actorEmail: author.authorEmail,
      actorUserId: null,
    },
  });

  // Team notification, as today (private or shared): only workspace owners.
  void notifyWorkspaceOwnersOfViewerComment({
    workspaceId: access.link.workspace_id,
    documentId: access.documentId,
    dataRoomId: access.link.data_room_id ?? null,
    viewerEmail: author.authorEmail,
    pageNumber: thread.page_number,
    quote: params.anchor.quote ?? null,
    commentBody: params.body.trim(),
  }).catch((err) => {
    console.error("[Comments] Owner notify failed", err);
  });

  return {
    thread: mapThread(thread),
    messages: [mapMessage(message, author.authorKey, true)],
  };
};

export const createCommentReply = async (
  req: NextRequest,
  params: {
    linkId: string;
    threadId: string;
    body: string;
  },
) => {
  const access = await ensureLinkCommentsAccess(
    req,
    "comments.reply",
    params.linkId,
  );
  const thread = await getVisibleThread(access, params.threadId);

  if (thread.state !== "open") {
    throw new CommentsApiError(
      409,
      "THREAD_RESOLVED",
      "Resolved threads can’t receive replies",
    );
  }

  const author = requireAuthor(access);

  const supabase = createSupabaseServiceClient();

  const { data: message, error: messageError } = await supabase
    .from("comment_messages")
    .insert({
      workspace_id: access.link.workspace_id,
      link_id: params.linkId,
      thread_id: thread.id,
      body: params.body.trim(),
      author_type: author.authorType,
      author_key: author.authorKey,
      author_label: author.authorEmail,
      author_email: author.authorEmail,
      author_color: author.authorColor,
    })
    .select("*")
    .single();

  if (messageError || !message) {
    throw new CommentsApiError(
      500,
      "COMMENTS_REPLY_CREATE_FAILED",
      messageError?.message ?? "Failed to add reply",
    );
  }

  const { error: touchThreadError } = await supabase
    .from("comment_threads")
    .update({
      updated_at: new Date().toISOString(),
    })
    .eq("id", thread.id)
    .eq("link_id", params.linkId);

  if (touchThreadError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_REPLY_CREATE_FAILED",
      touchThreadError.message,
    );
  }

  void recordCommentAuditEvent({
    workspaceId: access.link.workspace_id,
    documentId: thread.document_id,
    dataRoomId: access.link.data_room_id ?? null,
    linkId: params.linkId,
    threadId: thread.id,
    messageId: message.id,
    pageNumber: thread.page_number,
    quote: toCommentAnchor(thread.anchor).quote ?? null,
    bodyPreview: params.body.trim(),
    eventType: "comment_reply_sent",
    actor: {
      actorType: "viewer",
      actorEmail: author.authorEmail,
      actorUserId: null,
    },
  });

  void notifyWorkspaceOwnersOfViewerComment({
    workspaceId: access.link.workspace_id,
    documentId: thread.document_id,
    dataRoomId: access.link.data_room_id ?? null,
    viewerEmail: author.authorEmail,
    pageNumber: thread.page_number,
    quote: toCommentAnchor(thread.anchor).quote ?? null,
    commentBody: params.body.trim(),
  }).catch((err) => {
    console.error("[Comments] Owner notify failed", err);
  });

  return {
    message: mapMessage(message, author.authorKey, true),
  };
};

export const updateCommentThreadState = async (
  req: NextRequest,
  params: {
    linkId: string;
    threadId: string;
    action: "resolve" | "unresolve";
  },
) => {
  const access = await ensureLinkCommentsAccess(
    req,
    "comments.resolve",
    params.linkId,
  );
  const thread = await getVisibleThread(access, params.threadId);
  const author = requireAuthor(access);

  const supabase = createSupabaseServiceClient();
  const { data: firstMessage, error: firstMessageError } = await supabase
    .from("comment_messages")
    .select("id, author_key")
    .eq("thread_id", thread.id)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (firstMessageError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_RESOLVE_FAILED",
      firstMessageError.message,
    );
  }

  if (!firstMessage || firstMessage.author_key !== author.authorKey) {
    throw new CommentsApiError(
      403,
      "THREAD_RESOLVE_FORBIDDEN",
      "Only the thread creator can change resolve state",
    );
  }

  const nextState = params.action === "resolve" ? "resolved" : "open";
  const resolvedAt =
    params.action === "resolve" ? new Date().toISOString() : null;

  const { data: rawUpdatedThread, error: updateError } = await supabase
    .from("comment_threads")
    .update({
      state: nextState,
      resolved_at: resolvedAt,
      updated_at: new Date().toISOString(),
    })
    .eq("id", thread.id)
    .eq("link_id", params.linkId)
    .select("*")
    .single();

  if (updateError || !rawUpdatedThread) {
    throw new CommentsApiError(
      500,
      "COMMENTS_RESOLVE_FAILED",
      updateError?.message ?? "Failed to update thread state",
    );
  }
  const updatedThread = rawUpdatedThread as ThreadRow;

  void recordCommentAuditEvent({
    workspaceId: access.link.workspace_id,
    documentId: thread.document_id,
    dataRoomId: access.link.data_room_id ?? null,
    linkId: params.linkId,
    threadId: thread.id,
    messageId: null,
    pageNumber: updatedThread.page_number,
    quote: toCommentAnchor(updatedThread.anchor).quote ?? null,
    eventType:
      params.action === "resolve"
        ? "comment_thread_resolved"
        : "comment_thread_unresolved",
    actor: {
      actorType: "viewer",
      actorEmail: author.authorEmail,
      actorUserId: null,
    },
  });

  return {
    thread: mapThread(updatedThread),
  };
};

export const deleteCommentMessage = async (
  req: NextRequest,
  params: {
    linkId: string;
    messageId: string;
  },
) => {
  const access = await ensureLinkCommentsAccess(
    req,
    "comments.delete",
    params.linkId,
  );
  const supabase = createSupabaseServiceClient();

  const { data: message, error: messageError } = await supabase
    .from("comment_messages")
    .select("id, thread_id, author_key, link_id")
    .eq("id", params.messageId)
    .eq("link_id", params.linkId)
    .maybeSingle();

  if (messageError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_DELETE_FAILED",
      messageError.message,
    );
  }

  if (!message) {
    throw messageNotFound();
  }

  // A comment in a thread this viewer may not see answers like a missing one.
  const thread = await getVisibleThread(
    access,
    message.thread_id,
    messageNotFound,
  );

  const author = resolveAuthorContext(access, {
    requireForWrite: true,
  });

  if (!author || message.author_key !== author.authorKey) {
    throw new CommentsApiError(
      403,
      "COMMENT_DELETE_FORBIDDEN",
      "You can only delete your own comments",
    );
  }

  const now = new Date().toISOString();

  const { error: updateError } = await supabase
    .from("comment_messages")
    .update({
      state: "deleted",
      deleted_at: now,
      body: "[deleted]",
    })
    .eq("id", params.messageId)
    .eq("link_id", params.linkId);

  if (updateError) {
    throw new CommentsApiError(
      500,
      "COMMENTS_DELETE_FAILED",
      updateError.message,
    );
  }

  await supabase
    .from("comment_threads")
    .update({ updated_at: now })
    .eq("id", thread.id)
    .eq("link_id", params.linkId);

  return { success: true };
};
