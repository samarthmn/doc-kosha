import {
  renderButton,
  renderKeyValueTable,
  renderMutedText,
  renderParagraphHtml,
} from "../components";
import { escapeHtml } from "../escape";
import { renderBaseEmail } from "../layout";
import type { EmailContent } from "../types";

type WorkspaceAccessChangedEmailProps = {
  workspaceName: string;
  documentsAccess: "none" | "viewer" | "editor";
  dataRoomsAccessAll: "none" | "viewer" | "editor";
  /** The one room whose access changed, if it was one. */
  room?: { name: string; access: "none" | "viewer" | "editor" };
  settingsUrl: string;
};

const accessLabel: Record<"none" | "viewer" | "editor", string> = {
  none: "No access",
  viewer: "Viewer",
  editor: "Editor",
};

export const buildWorkspaceAccessChangedEmail = ({
  workspaceName,
  documentsAccess,
  dataRoomsAccessAll,
  room,
  settingsUrl,
}: WorkspaceAccessChangedEmailProps): EmailContent => {
  const safeWorkspaceName = escapeHtml(workspaceName);
  const title = "Workspace access updated";
  const preheader = `Your access for ${safeWorkspaceName} was changed.`;

  const roomLabel = room ? `Data room “${room.name}”` : null;

  const bodyHtml = [
    renderParagraphHtml(
      `Your access permissions in <strong>${safeWorkspaceName}</strong> were updated by a workspace owner.`,
    ),
    renderKeyValueTable([
      { label: "Documents", value: accessLabel[documentsAccess] },
      { label: "Data rooms (all)", value: accessLabel[dataRoomsAccessAll] },
      ...(room && roomLabel
        ? [{ label: roomLabel, value: accessLabel[room.access] }]
        : []),
    ]),
    renderButton("Review access", settingsUrl),
    renderMutedText(
      "If you did not expect this change, contact your workspace owner.",
    ),
  ].join("");

  const html = renderBaseEmail({
    title,
    preheader,
    bodyHtml,
  });

  const text = [
    `Your access permissions in ${workspaceName} were updated by a workspace owner.`,
    `Documents: ${accessLabel[documentsAccess]}`,
    `Data rooms (all): ${accessLabel[dataRoomsAccessAll]}`,
    ...(room && roomLabel ? [`${roomLabel}: ${accessLabel[room.access]}`] : []),
    `Review access: ${settingsUrl}`,
    "If you did not expect this change, contact your workspace owner.",
  ].join("\n");

  return {
    subject: "Your DocKosha workspace access was updated",
    html,
    text,
  };
};
