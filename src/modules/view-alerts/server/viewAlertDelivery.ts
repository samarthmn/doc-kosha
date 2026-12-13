import { z } from "zod";
import { clientEnv } from "@/lib/env";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { claimEmailDelivery, sendClaimedEmail } from "@/server/emailDeliveries";
import { buildViewAlertEmail } from "@/server/emails/templates/viewAlert";
import { resolveLinkNotificationRecipients } from "@/server/linkNotificationRecipients";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import {
  decideViewAlert,
  getViewAlertQuietMs,
  VIEW_ALERT_DAY_MS,
  VIEW_ALERT_HOUR_MS,
} from "../viewAlertPolicy";

const VIEW_ALERT_TEMPLATE = "view-alert";

export type ViewAlertVisit = {
  id: string;
  workspaceId: string;
  linkId: string;
  resourceType: "document" | "data_room";
  sessionId: string;
  viewerKeyHash: string;
  viewerEmail: string | null;
  startedAt: Date;
  lastSeenAt: Date;
  readingMs: number;
  /** Document ids, in the order opened. */
  filesOpened: string[];
  alertSentAt: Date | null;
  /** 1 for a session's first visit; 2 and up for returns after an alert. */
  visitNumber: number;
};

export type ViewAlertLink = {
  id: string;
  workspaceId: string;
  name: string;
  createdBy: string | null;
  emailNotify: boolean;
  collectEmailForAnalytics: boolean;
  documentId: string | null;
  dataRoomId: string | null;
};

type ViewAlertSubject =
  | {
      resourceType: "document";
      documentTitle: string;
      analyticsUrl: string;
    }
  | {
      resourceType: "data_room";
      dataRoomName: string;
      /** Titles of the files opened, in the order opened. */
      filesOpened: string[];
      analyticsUrl: string;
    };

type Claim =
  | { claimed: true; id: string; token: string }
  | { claimed: false; reason: "sent" | "in_progress" };

const visitAlertClaimSchema = z.enum([
  "claimed",
  "active",
  "viewer_limit",
  "link_hour_limit",
  "link_day_limit",
  "missing",
]);

/** What the database decided when asked to take a visit's alert. */
type VisitAlertClaim = z.infer<typeof visitAlertClaimSchema>;

export type ViewAlertDeliveryDependencies = {
  now: () => Date;
  quietMs: number;
  loadVisit: (visitId: string) => Promise<ViewAlertVisit | null>;
  loadLink: (linkId: string) => Promise<ViewAlertLink | null>;
  /** When this viewer was last alerted on this link, other visits only. */
  findLastViewerAlertAt: (args: {
    linkId: string;
    viewerKeyHash: string;
    excludeVisitId: string;
  }) => Promise<Date | null>;
  countLinkAlertsSince: (linkId: string, since: Date) => Promise<number>;
  hasEntitlement: (workspaceId: string) => Promise<boolean>;
  loadWorkspace: (
    workspaceId: string,
  ) => Promise<{ name: string; createdBy: string } | null>;
  isWorkspaceMember: (workspaceId: string, userId: string) => Promise<boolean>;
  loadUserEmail: (userId: string) => Promise<string | null>;
  loadSubject: (
    link: ViewAlertLink,
    visit: ViewAlertVisit,
  ) => Promise<ViewAlertSubject | null>;
  /**
   * Takes the visit's alert for sending, in the database: one claim at a time
   * per link, rechecking the viewer and link limits there. "claimed" also
   * when this visit already holds the claim (a retry).
   */
  claimVisitAlert: (args: {
    visitId: string;
    at: Date;
    lastSeenAt: Date;
  }) => Promise<VisitAlertClaim>;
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
  markAlertSent: (visitId: string, at: Date) => Promise<void>;
};

/**
 * Handles one queued 'view-alert' job: waits while the visit is active, then
 * claims the visit's alert in the database (which rechecks the limits, one
 * claim at a time per link), sends one email per recipient for the visit and
 * marks it alerted. Throws when a recipient could not be emailed, so the
 * queue retries; recipients already emailed are skipped on retry by their
 * delivery dedupe key.
 */
export async function deliverViewAlert(
  visitId: string,
  deps: ViewAlertDeliveryDependencies = createViewAlertDeliveryDependencies(),
): Promise<"sent" | "skipped" | "deferred"> {
  const visit = await deps.loadVisit(visitId);
  if (!visit) return "skipped";
  if (visit.alertSentAt) return "sent";

  const link = await deps.loadLink(visit.linkId);
  if (!link || link.workspaceId !== visit.workspaceId) return "skipped";

  const now = deps.now();
  const [lastAlertForViewerAt, linkAlertsLastHour, linkAlertsLastDay] =
    await Promise.all([
      deps.findLastViewerAlertAt({
        linkId: link.id,
        viewerKeyHash: visit.viewerKeyHash,
        excludeVisitId: visit.id,
      }),
      deps.countLinkAlertsSince(
        link.id,
        new Date(now.getTime() - VIEW_ALERT_HOUR_MS),
      ),
      deps.countLinkAlertsSince(
        link.id,
        new Date(now.getTime() - VIEW_ALERT_DAY_MS),
      ),
    ]);

  const decision = decideViewAlert({
    now,
    startedAt: visit.startedAt,
    lastSeenAt: visit.lastSeenAt,
    quietMs: deps.quietMs,
    emailNotify: link.emailNotify,
    lastAlertForViewerAt,
    linkAlertsLastHour,
    linkAlertsLastDay,
  });
  if (decision === "defer") return "deferred";
  if (decision !== "send") return "skipped";

  if (!(await deps.hasEntitlement(link.workspaceId))) return "skipped";

  const workspace = await deps.loadWorkspace(link.workspaceId);
  if (!workspace) return "skipped";

  // The link's creator (while still a member) and the workspace's creator.
  const recipients = await resolveLinkNotificationRecipients(
    {
      workspaceId: link.workspaceId,
      linkCreatedBy: link.createdBy,
      workspaceCreatedBy: workspace.createdBy,
    },
    deps,
  );
  if (recipients.length === 0) return "skipped";

  const subject = await deps.loadSubject(link, visit);
  if (!subject) return "skipped";

  // The checks above read the limits without a lock; the claim decides.
  const visitClaim = await deps.claimVisitAlert({
    visitId: visit.id,
    at: now,
    lastSeenAt: visit.lastSeenAt,
  });
  if (visitClaim === "active") return "deferred";
  if (visitClaim !== "claimed") return "skipped";

  // A session's later visits (returns after an alert) have their own keys.
  const visitKey =
    visit.visitNumber > 1
      ? `${visit.sessionId}:${visit.visitNumber}`
      : visit.sessionId;
  let undelivered = 0;
  for (const recipient of recipients) {
    const claim = await deps.claim({
      template: VIEW_ALERT_TEMPLATE,
      toEmail: recipient.email,
      userId: recipient.userId,
      workspaceId: link.workspaceId,
      dedupeKey: `view-alert:${link.id}:${visitKey}:${recipient.userId}`,
    });
    if (!claim.claimed) {
      // "sent": an earlier attempt already emailed this person.
      // "in_progress": another attempt is sending it now; retry later.
      if (claim.reason === "in_progress") undelivered += 1;
      continue;
    }

    const base = {
      viewerEmail: visit.viewerEmail,
      linkCollectsEmail: link.collectEmailForAnalytics,
      linkName: link.name,
      startedAt: visit.startedAt,
      readingMs: visit.readingMs,
      analyticsUrl: subject.analyticsUrl,
      recipientRole: recipient.role,
      workspaceName: workspace.name,
    };
    const email = buildViewAlertEmail(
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
            filesOpened: subject.filesOpened,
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
    throw new Error("View alert delivery incomplete");
  }

  await deps.markAlertSent(visit.id, now);
  return "sent";
}

const visitRowSchema = z.object({
  id: z.string().uuid(),
  workspace_id: z.string().uuid(),
  link_id: z.string().uuid(),
  resource_type: z.enum(["document", "data_room"]),
  session_id: z.string().min(1),
  viewer_key_hash: z.string().regex(/^[a-f0-9]{64}$/),
  viewer_email: z.string().nullable(),
  started_at: z.string(),
  last_seen_at: z.string(),
  reading_ms: z.number(),
  files_opened: z.array(z.string().uuid()),
  alert_sent_at: z.string().nullable(),
  visit_number: z.number().int().min(1),
});

const isUserNotFound = (error: { status?: number; code?: string }): boolean =>
  error.status === 404 || error.code === "user_not_found";

function createViewAlertDeliveryDependencies(): ViewAlertDeliveryDependencies {
  const admin = createSupabaseServiceClient();
  const appUrl = clientEnv.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "");

  return {
    now: () => new Date(),
    quietMs: getViewAlertQuietMs(),

    async loadVisit(visitId) {
      const { data, error } = await admin
        .from("link_visits")
        .select(
          "id, workspace_id, link_id, resource_type, session_id, viewer_key_hash, viewer_email, started_at, last_seen_at, reading_ms, files_opened, alert_sent_at, visit_number",
        )
        .eq("id", visitId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const row = visitRowSchema.parse(data);
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        linkId: row.link_id,
        resourceType: row.resource_type,
        sessionId: row.session_id,
        viewerKeyHash: row.viewer_key_hash,
        viewerEmail: row.viewer_email,
        startedAt: new Date(row.started_at),
        lastSeenAt: new Date(row.last_seen_at),
        readingMs: row.reading_ms,
        filesOpened: row.files_opened,
        alertSentAt: row.alert_sent_at ? new Date(row.alert_sent_at) : null,
        visitNumber: row.visit_number,
      };
    },

    async loadLink(linkId) {
      const { data, error } = await admin
        .from("links")
        .select(
          "id, workspace_id, name, created_by, email_notify, collect_email_for_analytics, document_id, data_room_id",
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
        emailNotify: Boolean(data.email_notify),
        collectEmailForAnalytics: Boolean(data.collect_email_for_analytics),
        documentId: data.document_id,
        dataRoomId: data.data_room_id,
      };
    },

    async findLastViewerAlertAt({ linkId, viewerKeyHash, excludeVisitId }) {
      const { data, error } = await admin
        .from("link_visits")
        .select("alert_sent_at")
        .eq("link_id", linkId)
        .eq("viewer_key_hash", viewerKeyHash)
        .neq("id", excludeVisitId)
        .not("alert_sent_at", "is", null)
        .order("alert_sent_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data?.alert_sent_at ? new Date(data.alert_sent_at) : null;
    },

    async countLinkAlertsSince(linkId, since) {
      const { count, error } = await admin
        .from("link_visits")
        .select("id", { count: "exact", head: true })
        .eq("link_id", linkId)
        .gte("alert_sent_at", since.toISOString());
      if (error) throw error;
      return count ?? 0;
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

    async loadSubject(link, visit) {
      if (link.dataRoomId) {
        const { data: room, error: roomError } = await admin
          .from("data_rooms")
          .select("name")
          .eq("id", link.dataRoomId)
          .maybeSingle();
        if (roomError) throw roomError;
        if (!room) return null;

        let filesOpened: string[] = [];
        if (visit.filesOpened.length > 0) {
          const { data: documents, error: documentsError } = await admin
            .from("documents")
            .select("id, title")
            .eq("data_room_id", link.dataRoomId)
            .in("id", visit.filesOpened);
          if (documentsError) throw documentsError;
          const titles = new Map(
            (documents ?? []).map((document) => [document.id, document.title]),
          );
          // Keep the order they were opened; drop files no longer in the room.
          filesOpened = visit.filesOpened.flatMap((documentId) => {
            const title = titles.get(documentId);
            return title ? [title] : [];
          });
        }

        return {
          resourceType: "data_room",
          dataRoomName: room.name,
          filesOpened,
          analyticsUrl: `${appUrl}/data-rooms/${link.dataRoomId}/analytics`,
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
        analyticsUrl: `${appUrl}/documents/view/${link.documentId}/analytics`,
      };
    },

    async claimVisitAlert({ visitId, at, lastSeenAt }) {
      const { data, error } = await admin.rpc("claim_link_visit_alert", {
        p_visit_id: visitId,
        p_at: at.toISOString(),
        p_last_seen_at: lastSeenAt.toISOString(),
      });
      if (error) throw error;
      return visitAlertClaimSchema.parse(data);
    },

    claim: (args) => claimEmailDelivery(args),

    send: (args) => sendClaimedEmail(args),

    async markAlertSent(visitId, at) {
      const { error } = await admin
        .from("link_visits")
        .update({ alert_sent_at: at.toISOString() })
        .eq("id", visitId)
        .is("alert_sent_at", null);
      if (error) throw error;
    },
  };
}
