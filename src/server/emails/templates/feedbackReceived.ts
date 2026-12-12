import {
  renderButton,
  renderKeyValueTable,
  renderMutedText,
  renderParagraph,
} from "../components";
import { escapeHtml } from "../escape";
import { renderBaseEmail } from "../layout";
import { styles } from "../styles";
import type { EmailContent } from "../types";
import type { LinkNotificationRecipientRole } from "@/server/linkNotificationRecipients";
import { formatViewAlertTime } from "./viewAlert";

type FeedbackReceivedEmailBase = {
  /** The sender's verified email, kept only on links that collect emails. */
  senderEmail: string | null;
  message: string;
  linkName: string;
  receivedAt: Date;
  analyticsUrl: string;
  recipientRole: LinkNotificationRecipientRole;
  workspaceName: string;
};

export type FeedbackReceivedEmailProps =
  | (FeedbackReceivedEmailBase & {
      resourceType: "document";
      documentTitle: string;
    })
  | (FeedbackReceivedEmailBase & {
      resourceType: "data_room";
      dataRoomName: string;
      /** The file the viewer was reading, when the feedback is about one. */
      fileName: string | null;
    });

const singleLine = (value: string): string => value.replace(/\s+/g, " ").trim();

const reasonText = (
  role: LinkNotificationRecipientRole,
  workspaceName: string,
): string => {
  const limit =
    "We send at most 5 feedback emails per link each hour; the rest wait in the link's analytics.";
  const stop = "To stop them, turn off Allow feedback in the link's settings.";
  switch (role) {
    case "link_and_workspace_creator":
      return `You're getting this email because you created this link and the workspace ${workspaceName}, and the link allows feedback. ${limit} ${stop}`;
    case "workspace_creator":
      return `You're getting this email because you created the workspace ${workspaceName} and this link allows feedback. ${limit} ${stop}`;
    case "link_creator":
    default:
      return `You're getting this email because you created this link and it allows feedback. ${limit} ${stop}`;
  }
};

/** The viewer's own words: escaped, line breaks kept. */
const renderMessage = (message: string): string =>
  [
    `<p style="${styles.paragraphTight}"><strong>Message</strong></p>`,
    `<p style="${styles.paragraph} border-left:3px solid #e5e7eb; padding-left:12px;">`,
    escapeHtml(message.trim()).replace(/\r\n|\r|\n/g, "<br>"),
    "</p>",
  ].join("");

export const buildFeedbackReceivedEmail = (
  props: FeedbackReceivedEmailProps,
): EmailContent => {
  const senderEmail = props.senderEmail ? singleLine(props.senderEmail) : "";
  const who = senderEmail || "Someone";
  const linkName = singleLine(props.linkName) || "Untitled link";
  const when = formatViewAlertTime(props.receivedAt);
  const message = props.message.trim();
  const reason = reasonText(
    props.recipientRole,
    singleLine(props.workspaceName),
  );

  const isRoom = props.resourceType === "data_room";
  const subjectName = isRoom
    ? singleLine(props.dataRoomName)
    : singleLine(props.documentTitle);
  const summary = `${who} left feedback on ${subjectName}`;
  const buttonLabel = "View feedback";

  const fileName = isRoom && props.fileName ? singleLine(props.fileName) : null;
  const details = [
    { label: "Who", value: who },
    isRoom
      ? { label: "Data room", value: subjectName }
      : { label: "File", value: subjectName },
    ...(fileName ? [{ label: "File", value: fileName }] : []),
    { label: "Link", value: linkName },
    { label: "When", value: when },
  ];

  const bodyHtml = [
    renderParagraph(`${summary}.`),
    renderKeyValueTable(details),
    renderMessage(message),
    renderButton(buttonLabel, props.analyticsUrl),
    renderMutedText(reason),
  ].join("");

  const html = renderBaseEmail({
    title: "You have new feedback",
    preheader: `${summary}.`,
    bodyHtml,
  });

  const text = [
    `${summary}.`,
    "",
    ...details.map((item) => `${item.label}: ${item.value}`),
    "",
    "Message:",
    message,
    "",
    `${buttonLabel}: ${props.analyticsUrl}`,
    "",
    reason,
  ].join("\n");

  return { subject: summary, html, text };
};
