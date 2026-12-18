/** A comment-route answer: the routes send `{ error, code }` with `status`. */
export class CommentsApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CommentsApiError";
  }
}

/** The answer for a thread the viewer may not see, or that does not exist. */
export const threadNotFound = (): CommentsApiError =>
  new CommentsApiError(404, "THREAD_NOT_FOUND", "Comment thread not found");

/** The answer for a comment the viewer may not see, or that does not exist. */
export const messageNotFound = (): CommentsApiError =>
  new CommentsApiError(404, "MESSAGE_NOT_FOUND", "Comment not found");

export const linkNotFound = (): CommentsApiError =>
  new CommentsApiError(404, "LINK_NOT_FOUND", "Link not found");
