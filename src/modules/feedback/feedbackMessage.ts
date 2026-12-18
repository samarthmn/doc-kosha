/**
 * The viewer's message in a stored feedback submission ({ message }). Older
 * rows that stored something else read as their text, or as nothing.
 */
export const readFeedbackMessage = (submission: unknown): string => {
  if (typeof submission === "string") return submission;
  if (
    submission &&
    typeof submission === "object" &&
    !Array.isArray(submission) &&
    typeof (submission as { message?: unknown }).message === "string"
  ) {
    return (submission as { message: string }).message;
  }
  return "";
};
