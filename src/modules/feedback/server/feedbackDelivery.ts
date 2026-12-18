import { clientEnv } from "@/lib/env";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { claimEmailDelivery, sendClaimedEmail } from "@/server/emailDeliveries";
import { buildFeedbackReceivedEmail } from "@/server/emails/templates/feedbackReceived";
import { resolveLinkNotificationRecipients } from "@/server/linkNotificationRecipients";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import type { Database } from "@/types/generated/supabase";
import { readFeedbackMessage } from "../feedbackMessage";
import {
  countFeedbackEmails,
  decideFeedbackEmail,
  FEEDBACK_EMAIL_TEMPLATE,
  FEEDBACK_HOUR_MS,
  feedbackEmailDedupeKey,
} from "../feedbackPolicy";

export type FeedbackEmailRecord = {
  id: string;
  workspaceId: string;
  /** Null once the link is deleted. */
  linkId: string | null;
  resourceType: Database["public"]["Enums"]["resource_type"];
  resourceId: string;
  message: string;
  /** Kept only on links that collect verified emails. */
  viewerEmail: string | null;
  createdAt: Date;
};

export type FeedbackEmailLink = {
  id: string;
  workspaceId: string;
  name: string;
  createdBy: string | null;
  showFeedback: boolean;
  documentId: string | null;
  dataRoomId: string | null;
};

export type FeedbackEmailSubject =
  | {
      resourceType: "document";
      documentTitle: string;
      analyticsUrl: string;
    }
  | {
      resourceType: "data_room";
      dataRoomName: string;
      fileName: string | null;
      analyticsUrl: string;
    };

type Claim =
  | { claimed: true; id: string; token: string }
  | { claimed: false; reason: "sent" | "in_progress" };

export type FeedbackDeliveryDependencies = {
  now: () => Date;
  loadFeedback: (feedbackId: string) => Promise<FeedbackEmailRecord | null>;
  loadLink: (linkId: string) => Promise<FeedbackEmailLink | null>;
  /**
   * Feedback emails for this link since `since`, one per feedback whoever got
   * it, leaving out `excludeFeedbackId`.
   */
  countLinkFeedbackEmailsSince: (args: {
    linkId: string;
    since: Date;
    excludeFeedbackId: string;
  }) => Promise<number>;
  hasEntitlement: (workspaceId: string) => Promise<boolean>;
  loadWorkspace: (
    workspaceId: string,
  ) => Promise<{ name: string; createdBy: string } | null>;
  isWorkspaceMember: (workspaceId: string, userId: string) => Promise<boolean>;
  loadUserEmail: (userId: string) => Promise<string | null>;
  loadSubject: (
    link: FeedbackEmailLink,
    feedback: FeedbackEmailRecord,
  ) => Promise<FeedbackEmailSubject | null>;
  claim: (args: {
    template: string;
    toEmail: string;
    userId: string;
    workspaceId: string;
    dedupeKey: string;
  }) => Promise<Claim>;
  send: (args: {
    id: string;
    claimToken: string;
    toEmail: string;
    subject: string;
    html: string;
    text: string;
  }) => Promise<boolean>;
};

/**
 * Handles one queued 'feedback-received' job: emails the view-alert
 * recipients (the link's creator and the workspace's creator) while the link
 * still allows feedback, at most five feedback emails per link in an hour;
 * the rest wait in the link's analytics. Throws when a recipient could not be
 * emailed, so the queue retries; recipients already emailed are skipped on
 * retry by their delivery dedupe key.
 */
export async function deliverFeedbackEmail(
  feedbackId: string,
  deps: FeedbackDeliveryDependencies = createFeedbackDeliveryDependencies(),
): Promise<"sent" | "skipped"> {
  const feedback = await deps.loadFeedback(feedbackId);
  if (!feedback?.linkId) return "skipped";

  const link = await deps.loadLink(feedback.linkId);
  if (!link || link.workspaceId !== feedback.workspaceId) return "skipped";

  const now = deps.now();
  const linkEmailsLastHour = await deps.countLinkFeedbackEmailsSince({
    linkId: link.id,
    since: new Date(now.getTime() - FEEDBACK_HOUR_MS),
    excludeFeedbackId: feedback.id,
  });
  const decision = decideFeedbackEmail({
    showFeedback: link.showFeedback,
    linkEmailsLastHour,
  });
  if (decision !== "send") return "skipped";

  if (!(await deps.hasEntitlement(link.workspaceId))) return "skipped";

  const workspace = await deps.loadWorkspace(link.workspaceId);
  if (!workspace) return "skipped";

  const recipients = await resolveLinkNotificationRecipients(
    {
      workspaceId: link.workspaceId,
      linkCreatedBy: link.createdBy,
      workspaceCreatedBy: workspace.createdBy,
    },
    deps,
  );
  if (recipients.length === 0) return "skipped";

  const subject = await deps.loadSubject(link, feedback);
  if (!subject) return "skipped";

  let undelivered = 0;
  for (const recipient of recipients) {
    const claim = await deps.claim({
      template: FEEDBACK_EMAIL_TEMPLATE,
      toEmail: recipient.email,
      userId: recipient.userId,
      workspaceId: link.workspaceId,
      dedupeKey: feedbackEmailDedupeKey({
        linkId: link.id,
        feedbackId: feedback.id,
        userId: recipient.userId,
      }),
    });
    if (!claim.claimed) {
      // "sent": an earlier attempt already emailed this person.
      // "in_progress": another attempt is sending it now; retry later.
      if (claim.reason === "in_progress") undelivered += 1;
      continue;
    }

    const base = {
      senderEmail: feedback.viewerEmail,
      message: feedback.message,
      linkName: link.name,
      receivedAt: feedback.createdAt,
      analyticsUrl: subject.analyticsUrl,
      recipientRole: recipient.role,
      workspaceName: workspace.name,
    };
    const email = buildFeedbackReceivedEmail(
      subject.resourceType === "document"
        ? {
            ...base,
            resourceType: "document",
            documentTitle: subject.documentTitle,
          }
        : {
            ...base,
            resourceType: "data_room",
            dataRoomName: subject.dataRoomName,
            fileName: subject.fileName,
          },
    );
    const sent = await deps.send({
      id: claim.id,
      claimToken: claim.token,
      toEmail: recipient.email,
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    if (!sent) undelivered += 1;
  }

  if (undelivered > 0) {
    throw new Error("Feedback email delivery incomplete");
  }
  return "sent";
}

const isUserNotFound = (error: { status?: number; code?: string }): boolean =>
  error.status === 404 || error.code === "user_not_found";

function createFeedbackDeliveryDependencies(): FeedbackDeliveryDependencies {
  const admin = createSupabaseServiceClient();
  const appUrl = clientEnv.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "");

  return {
    now: () => new Date(),

    async loadFeedback(feedbackId) {
      const { data, error } = await admin
        .from("feedback")
        .select(
          "id, workspace_id, link_id, resource_type, resource_id, submission, viewer_email, created_at",
        )
        .eq("id", feedbackId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return {
        id: data.id,
        workspaceId: data.workspace_id,
        linkId: data.link_id,
        resourceType: data.resource_type,
        resourceId: data.resource_id,
        message: readFeedbackMessage(data.submission),
        viewerEmail: data.viewer_email,
        createdAt: new Date(data.created_at),
      };
    },

    async loadLink(linkId) {
      const { data, error } = await admin
        .from("links")
        .select(
          "id, workspace_id, name, created_by, show_feedback, document_id, data_room_id",
        )
        .eq("id", linkId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return {
        id: data.id,
        workspaceId: data.workspace_id,
        name: data.name,
        createdBy: data.created_by,
        showFeedback: Boolean(data.show_feedback),
        documentId: data.document_id,
        dataRoomId: data.data_room_id,
      };
    },

    async countLinkFeedbackEmailsSince({ linkId, since, excludeFeedbackId }) {
      const { data, error } = await admin
        .from("email_deliveries")
        .select("dedupe_key")
        .eq("template", FEEDBACK_EMAIL_TEMPLATE)
        .like("dedupe_key", `${FEEDBACK_EMAIL_TEMPLATE}:${linkId}:%`)
        .in("state", ["sent", "claimed"])
        .gte("created_at", since.toISOString());
      if (error) throw error;
      return countFeedbackEmails(
        (data ?? []).map((row) => row.dedupe_key),
        excludeFeedbackId,
      );
    },

    hasEntitlement: (workspaceId) => hasWorkspaceEntitlement(workspaceId),

    async loadWorkspace(workspaceId) {
      const { data, error } = await admin
        .from("workspaces")
        .select("name, created_by")
        .eq("id", workspaceId)
        .maybeSingle();
      if (error) throw error;
      return data ? { name: data.name, createdBy: data.created_by } : null;
    },

    async isWorkspaceMember(workspaceId, userId) {
      const { data, error } = await admin
        .from("workspace_members")
        .select("user_id")
        .eq("workspace_id", workspaceId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      return Boolean(data);
    },

    async loadUserEmail(userId) {
      const { data, error } = await admin.auth.admin.getUserById(userId);
      if (error) {
        if (isUserNotFound(error)) return null;
        throw error;
      }
      return data.user?.email?.trim() || null;
    },

    async loadSubject(link, feedback) {
      if (link.dataRoomId) {
        const { data: room, error: roomError } = await admin
          .from("data_rooms")
          .select("name")
          .eq("id", link.dataRoomId)
          .maybeSingle();
        if (roomError) throw roomError;
        if (!room) return null;

        let fileName: string | null = null;
        if (feedback.resourceType === "document") {
          const { data: document, error: documentError } = await admin
            .from("documents")
            .select("title")
            .eq("id", feedback.resourceId)
            .eq("data_room_id", link.dataRoomId)
            .maybeSingle();
          if (documentError) throw documentError;
          fileName = document?.title || null;
        }

        return {
          resourceType: "data_room",
          dataRoomName: room.name,
          fileName,
          analyticsUrl: `${appUrl}/data-rooms/${link.dataRoomId}/analytics#feedback`,
        };
      }

      if (!link.documentId) return null;
      const { data: document, error } = await admin
        .from("documents")
        .select("title")
        .eq("id", link.documentId)
        .maybeSingle();
      if (error) throw error;
      if (!document) return null;
      return {
        resourceType: "document",
        documentTitle: document.title || "Document",
        analyticsUrl: `${appUrl}/documents/view/${link.documentId}/analytics#feedback`,
      };
    },

    claim: (args) => claimEmailDelivery(args),

    send: (args) => sendClaimedEmail(args),
  };
}
