import { clientEnv } from "@/lib/env";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { claimEmailDelivery, sendClaimedEmail } from "@/server/emailDeliveries";
import { buildWorkspaceAccessChangedEmail } from "@/server/emails/templates";
import { getOrCreateNotificationPreferences } from "@/server/notificationPreferences";

type AccessLevel = "none" | "viewer" | "editor";

export type WorkspaceAccessChange = {
  workspaceId: string;
  workspaceName: string;
  /** The member whose access changed. */
  userId: string;
  documentsAccess: AccessLevel;
  dataRoomsAccessAll: AccessLevel;
  /** Set when one room's access changed: what the member may do there now. */
  room?: { name: string; access: AccessLevel };
};

/**
 * Tells a member that an owner changed their access, unless they turned these
 * emails off. The Settings page and a room's Access page both use it. Never
 * throws: the change itself is done.
 */
export const sendWorkspaceAccessChangedEmail = async (
  change: WorkspaceAccessChange,
): Promise<void> => {
  const { workspaceId, userId } = change;
  try {
    const { data, error } =
      await createSupabaseServiceClient().auth.admin.getUserById(userId);
    if (error) throw error;
    const toEmail = data.user?.email;
    if (!toEmail) return;

    const preferences = await getOrCreateNotificationPreferences(userId);
    if (!preferences.securityWorkspaceEmailsEnabled) return;

    const claim = await claimEmailDelivery({
      template: "workspace-access-changed",
      toEmail,
      userId,
      workspaceId,
    });
    if (!claim.claimed) return;

    const email = buildWorkspaceAccessChangedEmail({
      workspaceName: change.workspaceName,
      documentsAccess: change.documentsAccess,
      dataRoomsAccessAll: change.dataRoomsAccessAll,
      room: change.room,
      settingsUrl: `${clientEnv.NEXT_PUBLIC_APP_URL}/settings?tab=notifications`,
    });
    await sendClaimedEmail({
      id: claim.id,
      claimToken: claim.token,
      toEmail,
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
  } catch (error) {
    console.error("[workspace-access] failed to send access-change email", {
      workspaceId,
      userId,
      error,
    });
  }
};
