/** Why this person gets a link's email; the email says so in words. */
export type LinkNotificationRecipientRole =
  "link_creator" | "workspace_creator" | "link_and_workspace_creator";

export type LinkNotificationRecipient = {
  userId: string;
  email: string;
  role: LinkNotificationRecipientRole;
};

export type LinkNotificationRecipientLookups = {
  isWorkspaceMember: (workspaceId: string, userId: string) => Promise<boolean>;
  loadUserEmail: (userId: string) => Promise<string | null>;
};

/**
 * Who gets a link's view alerts and feedback emails: the link's creator
 * (while still a member) and the workspace's creator, one email each; one
 * email when they are the same person. People without an email are left out.
 */
export const resolveLinkNotificationRecipients = async (
  args: {
    workspaceId: string;
    linkCreatedBy: string | null;
    workspaceCreatedBy: string;
  },
  lookups: LinkNotificationRecipientLookups,
): Promise<LinkNotificationRecipient[]> => {
  const candidates: Array<{
    userId: string;
    role: LinkNotificationRecipientRole;
  }> = [];
  if (args.linkCreatedBy && args.linkCreatedBy === args.workspaceCreatedBy) {
    candidates.push({
      userId: args.linkCreatedBy,
      role: "link_and_workspace_creator",
    });
  } else {
    if (
      args.linkCreatedBy &&
      (await lookups.isWorkspaceMember(args.workspaceId, args.linkCreatedBy))
    ) {
      candidates.push({ userId: args.linkCreatedBy, role: "link_creator" });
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
