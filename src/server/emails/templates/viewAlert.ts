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

/** Why this person gets the alert; the email says so in words. */
export type ViewAlertRecipientRole =
  "link_creator" | "workspace_creator" | "link_and_workspace_creator";

type ViewAlertEmailBase = {
  /** Shown only when `linkCollectsEmail` is true; otherwise "Someone". */
  viewerEmail: string | null;
  linkCollectsEmail: boolean;
  linkName: string;
  startedAt: Date;
  readingMs: number;
  analyticsUrl: string;
  recipientRole: ViewAlertRecipientRole;
  workspaceName: string;
};

export type ViewAlertEmailProps =
  | (ViewAlertEmailBase & {
      resourceType: "document";
      documentTitle: string;
    })
  | (ViewAlertEmailBase & {
      resourceType: "data_room";
      dataRoomName: string;
      /** Titles of the files opened, in the order they were opened. */
      filesOpened: string[];
    });

/** A room alert lists this many files, then "and N more". */
const VIEW_ALERT_MAX_LISTED_FILES = 20;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const pad = (value: number): string => String(value).padStart(2, "0");

/** "12 Dec 2026, 14:05 UTC" — the same text in every mail client. */
export const formatViewAlertTime = (date: Date): string =>
  `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())} UTC`;

/** "45 s", "4 min 30 s", "1 h 5 min". Partial seconds are dropped. */
export const formatReadingTime = (ms: number): string => {
  const totalSeconds = Number.isFinite(ms)
    ? Math.floor(Math.max(ms, 0) / 1000)
    : 0;
  if (totalSeconds < 60) {
    return `${totalSeconds} s`;
  }
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
};

const singleLine = (value: string): string => value.replace(/\s+/g, " ").trim();

const reasonText = (
  role: ViewAlertRecipientRole,
  workspaceName: string,
): string => {
  const stop =
    "To stop them, turn off Email notifications in the link's settings.";
  switch (role) {
    case "link_and_workspace_creator":
      return `You're getting this email because you created this link and the workspace ${workspaceName}, and the link's email notifications are on. ${stop}`;
    case "workspace_creator":
      return `You're getting this email because you created the workspace ${workspaceName} and this link's email notifications are on. ${stop}`;
    case "link_creator":
    default:
      return `You're getting this email because you created this link and its email notifications are on. ${stop}`;
  }
};

const renderFileList = (files: string[]): { html: string; text: string } => {
  if (files.length === 0) {
    return {
      html: renderParagraph("No files opened"),
      text: "Files opened: No files opened",
    };
  }
  const listed = files.slice(0, VIEW_ALERT_MAX_LISTED_FILES);
  const remaining = files.length - listed.length;
  const items = listed.map(
    (file) =>
      `<li style="${styles.paragraphTight}">${escapeHtml(singleLine(file))}</li>`,
  );
  if (remaining > 0) {
    items.push(
      `<li style="${styles.paragraphTight}">${escapeHtml(`and ${remaining} more`)}</li>`,
    );
  }
  return {
    html: [
      `<p style="${styles.paragraphTight}"><strong>Files opened</strong></p>`,
      `<ul style="margin:0 0 16px 0; padding-left:20px;">${items.join("")}</ul>`,
    ].join(""),
    text: [
      "Files opened:",
      ...listed.map((file) => `- ${singleLine(file)}`),
      ...(remaining > 0 ? [`- and ${remaining} more`] : []),
    ].join("\n"),
  };
};

export const buildViewAlertEmail = (
  props: ViewAlertEmailProps,
): EmailContent => {
  const viewerEmail = props.viewerEmail ? singleLine(props.viewerEmail) : "";
  const who = props.linkCollectsEmail && viewerEmail ? viewerEmail : "Someone";
  const linkName = singleLine(props.linkName);
  const when = formatViewAlertTime(props.startedAt);
  const readingTime = formatReadingTime(props.readingMs);
  const reason = reasonText(
    props.recipientRole,
    singleLine(props.workspaceName),
  );

  const isRoom = props.resourceType === "data_room";
  const subjectName = isRoom
    ? singleLine(props.dataRoomName)
    : singleLine(props.documentTitle);
  const summary = isRoom
    ? `${who} visited ${subjectName}`
    : `${who} viewed ${subjectName}`;
  const title = isRoom ? "Your data room was visited" : "Your link was viewed";
  const buttonLabel = isRoom
    ? "View data room analytics"
    : "View link analytics";

  const details = [
    { label: "Who", value: who },
    isRoom
      ? { label: "Data room", value: subjectName }
      : { label: "File", value: subjectName },
    { label: "Link", value: linkName },
    { label: "When", value: when },
    { label: "Reading time", value: readingTime },
  ];
  const files = isRoom ? renderFileList(props.filesOpened) : null;

  const bodyHtml = [
    renderParagraph(`${summary}.`),
    renderKeyValueTable(details),
    files?.html ?? "",
    renderButton(buttonLabel, props.analyticsUrl),
    renderMutedText(reason),
  ].join("");

  const html = renderBaseEmail({
    title,
    preheader: `${summary}.`,
    bodyHtml,
  });

  const text = [
    `${summary}.`,
    "",
    ...details.map((item) => `${item.label}: ${item.value}`),
    ...(files ? ["", files.text] : []),
    "",
    `${buttonLabel}: ${props.analyticsUrl}`,
    "",
    reason,
  ].join("\n");

  return { subject: summary, html, text };
};
