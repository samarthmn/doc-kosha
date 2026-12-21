import { createHmac } from "node:crypto";
import { serverEnv } from "@/lib/env";
import { normalizeViewerEmail } from "@/server/linkAllowlist";

/**
 * The outside party of a private comment thread: one verified email on one
 * link. The key is a keyed hash (HMAC-SHA256, 64 hex characters) of the link
 * id and the normalised email, so the database never holds the raw email in
 * this column and the same person on another link is another party. Never an
 * IP address.
 *
 * Same secret as the comment author key: `COMMENTS_AUTHOR_SECRET`, else
 * `COOKIE_SECRET`. Rotating it hides existing private threads from their
 * viewers (the team still sees them); it never shows them to anyone else.
 */
export const commentPartyKey = (linkId: string, email: string): string => {
  const secret = serverEnv.COMMENTS_AUTHOR_SECRET ?? serverEnv.COOKIE_SECRET;
  return createHmac("sha256", secret)
    .update(`comment-party:v1:${linkId}:${normalizeViewerEmail(email)}`)
    .digest("hex");
};

/** The viewer's party key on this link; null for an unverified viewer. */
export const viewerPartyKey = (
  linkId: string,
  verifiedEmail: string | null,
): string | null =>
  verifiedEmail ? commentPartyKey(linkId, verifiedEmail) : null;

/**
 * PostgREST `or` filter: the threads this viewer may see on a link. Shared
 * threads, plus the private threads of the viewer's own party. An unverified
 * viewer (no party) sees shared threads only, and a team-only private thread
 * (no party key) matches no viewer. The key is hex, so it needs no quoting.
 */
export const viewerThreadFilter = (partyKey: string | null): string => {
  if (partyKey !== null && !/^[0-9a-f]{64}$/.test(partyKey)) {
    throw new Error("comments: malformed party key");
  }
  return partyKey
    ? `visibility.eq.shared,and(visibility.eq.private,party_key.eq.${partyKey})`
    : "visibility.eq.shared";
};
