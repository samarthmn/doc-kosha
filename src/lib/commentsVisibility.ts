/**
 * Comment visibility per link (Sprint 3, task 14).
 *
 * - `shared` (default): everyone who opens the link reads every comment.
 * - `private`: each verified viewer sees only the threads they started and
 *   the team's replies in them. A thread the team starts stays team-only.
 *
 * Columns: `links.comments_visibility`, `comment_threads.visibility` and
 * `comment_threads.party_key` (migration `20261218100600_private_comments`).
 * A thread keeps the mode it was created in.
 */

export const COMMENTS_VISIBILITY_VALUES = ["shared", "private"] as const;
export type CommentsVisibility = (typeof COMMENTS_VISIBILITY_VALUES)[number];
export const DEFAULT_COMMENTS_VISIBILITY: CommentsVisibility = "shared";

/** The link columns this sprint adds; the generated types gain them later. */
export type LinkCommentsVisibilityColumns = {
  comments_visibility?: CommentsVisibility;
};

/** The thread columns this sprint adds. */
export type CommentThreadVisibilityColumns = {
  visibility?: CommentsVisibility;
  party_key?: string | null;
};

/** The link's option from a `links` row; only `"private"` is private. */
export const readLinkCommentsVisibility = (row: unknown): CommentsVisibility =>
  row !== null &&
  typeof row === "object" &&
  (row as { comments_visibility?: unknown }).comments_visibility === "private"
    ? "private"
    : "shared";

/**
 * A thread's mode from a `comment_threads` row. Anything but `"shared"` is
 * private, so an unknown value never makes a thread public.
 */
export const readThreadVisibility = (row: unknown): CommentsVisibility =>
  row !== null &&
  typeof row === "object" &&
  (row as { visibility?: unknown }).visibility === "shared"
    ? "shared"
    : "private";

/** A thread's party key, or null (shared, or team-only private). */
export const readThreadPartyKey = (row: unknown): string | null => {
  if (row === null || typeof row !== "object") return null;
  const value = (row as { party_key?: unknown }).party_key;
  return typeof value === "string" && value.length > 0 ? value : null;
};
