import { z } from "zod";
import { PUBLIC_FEEDBACK_SUBMISSION_MAX_CHARS } from "@/lib/constants";

const isBoundedJson = (value: unknown): boolean => {
  try {
    const serialized = JSON.stringify(value);
    return (
      typeof serialized === "string" &&
      serialized.length <= PUBLIC_FEEDBACK_SUBMISSION_MAX_CHARS
    );
  } catch {
    return false;
  }
};

/**
 * A viewer's feedback: one message. Other keys, the browser's email included,
 * are dropped; the server adds the verified email itself.
 */
export const publicFeedbackSubmissionSchema = z
  .object({ message: z.string().trim().min(1) })
  .refine(isBoundedJson, { message: "Feedback submission is too large" });

export const sanitizePublicFeedbackSubmission = (
  submission: unknown,
  options: {
    collectEmailForAnalytics: boolean;
    verifiedEmail: string | null;
  },
): unknown => {
  const parsedRecord = z.record(z.string(), z.unknown()).safeParse(submission);
  if (!parsedRecord.success) return submission;

  const withoutEmail = Object.fromEntries(
    Object.entries(parsedRecord.data).filter(([key]) => key !== "email"),
  );

  if (!options.collectEmailForAnalytics || !options.verifiedEmail) {
    return withoutEmail;
  }

  return {
    ...withoutEmail,
    email: options.verifiedEmail.trim().toLowerCase(),
  };
};
