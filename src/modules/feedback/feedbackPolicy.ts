/** A viewer leaves at most this much feedback per link each hour. */
export const FEEDBACK_VIEWER_HOUR_LIMIT = 5;
/** At most this many feedback emails per link each hour; the rest wait in analytics. */
export const FEEDBACK_EMAIL_LINK_HOUR_LIMIT = 5;
export const FEEDBACK_HOUR_MS = 60 * 60 * 1000;

export const FEEDBACK_EMAIL_TEMPLATE = "feedback-received";

export type FeedbackEmailDecision =
  "send" | { skip: "feedback_off" | "link_hour_limit" };

/**
 * Whether one feedback is emailed: only while the link still allows feedback,
 * and only while the link has had fewer than five feedback emails in the
 * past hour (this feedback not counted).
 */
export const decideFeedbackEmail = (input: {
  showFeedback: boolean;
  linkEmailsLastHour: number;
}): FeedbackEmailDecision => {
  if (!input.showFeedback) return { skip: "feedback_off" };
  if (input.linkEmailsLastHour >= FEEDBACK_EMAIL_LINK_HOUR_LIMIT) {
    return { skip: "link_hour_limit" };
  }
  return "send";
};

/** The delivery key of one feedback email to one person. */
export const feedbackEmailDedupeKey = (args: {
  linkId: string;
  feedbackId: string;
  userId: string;
}): string =>
  `${FEEDBACK_EMAIL_TEMPLATE}:${args.linkId}:${args.feedbackId}:${args.userId}`;

/**
 * Feedback emails counted once per feedback, whoever received them: the
 * distinct feedback ids in delivery keys "feedback-received:<link>:<feedback>:<user>",
 * leaving out `excludeFeedbackId` (the one being sent).
 */
export const countFeedbackEmails = (
  dedupeKeys: ReadonlyArray<string | null>,
  excludeFeedbackId: string,
): number => {
  const feedbackIds = new Set<string>();
  for (const key of dedupeKeys) {
    const parts = key?.split(":") ?? [];
    if (parts.length !== 4 || parts[0] !== FEEDBACK_EMAIL_TEMPLATE) continue;
    const feedbackId = parts[2];
    if (feedbackId && feedbackId !== excludeFeedbackId) {
      feedbackIds.add(feedbackId);
    }
  }
  return feedbackIds.size;
};
