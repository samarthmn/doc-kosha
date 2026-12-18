/** One feedback card in analytics (GET /api/analytics/feedback). */
export type FeedbackListItem = {
  id: string;
  message: string;
  /** Kept only when the link collects verified emails. */
  senderEmail: string | null;
  linkName: string;
  fileName: string | null;
  createdAt: string;
};

export type FeedbackListPage = {
  items: FeedbackListItem[];
  nextCursor: string | null;
};
