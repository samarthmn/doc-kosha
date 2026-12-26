import type { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";

/** Why this person gets a link's email; the email says so in words. */
export type LinkNotificationRecipientRole =
  "link_creator" | "workspace_creator" | "link_and_workspace_creator";

type LinkNotificationRecipient = {
  userId: string;
  email: string;
  role: LinkNotificationRecipientRole;
};

/** The link and what it shares. */
export type NotificationLink = {
  workspaceId: string;
  documentId: string | null;
  dataRoomId: string | null;
  createdBy: string | null;
};

type LinkNotificationRecipientLookups = {
  /** Whether the person may open the link's document or room now. */
  mayOpenLinkTarget: (
    link: NotificationLink,
    userId: string,
  ) => Promise<boolean>;
  loadUserEmail: (userId: string) => Promise<string | null>;
};

type LinkTargetRightsClient = {
  rpc: (
    fn: "user_can_read_link_target",
    args: {
      p_user_id: string;
      p_workspace_id: string;
      p_document_id: string | null;
      p_data_room_id: string | null;
    },
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

/** `mayOpenLinkTarget` read with the service client: a job has no session. */
export const userMayOpenLinkTarget = async (
  admin: ReturnType<typeof createSupabaseServiceClient>,
  link: NotificationLink,
  userId: string,
): Promise<boolean> => {
  const { data, error } = await (
    admin as unknown as LinkTargetRightsClient
  ).rpc("user_can_read_link_target", {
    p_user_id: userId,
    p_workspace_id: link.workspaceId,
    p_document_id: link.documentId,
    p_data_room_id: link.dataRoomId,
  });
  if (error) throw error;
  return data === true;
};

/**
 * Who gets a link's view alerts and feedback emails: the link's creator
 * (while they may open its document or room) and the workspace's creator, one
 * email each; one email when they are the same person. People without an email
 * are left out.
 */
export const resolveLinkNotificationRecipients = async (
  args: {
    link: NotificationLink;
    workspaceCreatedBy: string;
  },
  lookups: LinkNotificationRecipientLookups,
): Promise<LinkNotificationRecipient[]> => {
  const candidates: Array<{
    userId: string;
    role: LinkNotificationRecipientRole;
  }> = [];
  const linkCreatedBy = args.link.createdBy;
  if (linkCreatedBy && linkCreatedBy === args.workspaceCreatedBy) {
    candidates.push({
      userId: linkCreatedBy,
      role: "link_and_workspace_creator",
    });
  } else {
    if (
      linkCreatedBy &&
      (await lookups.mayOpenLinkTarget(args.link, linkCreatedBy))
    ) {
      candidates.push({ userId: linkCreatedBy, role: "link_creator" });
    }
    candidates.push({
      userId: args.workspaceCreatedBy,
      role: "workspace_creator",
    });
  }

  const recipients: LinkNotificationRecipient[] = [];
  for (const candidate of candidates) {
    const email = (await lookups.loadUserEmail(candidate.userId))?.trim();
    if (email) {
      recipients.push({ ...candidate, email });
    }
  }
  return recipients;
};
