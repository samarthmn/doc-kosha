import type { SupabaseClient } from "@supabase/supabase-js";

import { sanitizePublicFeedbackSubmission } from "@/lib/validators/publicSubmissions";
import { consumeRateLimit, hashRateLimitIdentifier } from "@/server/rateLimit";
import type { Database, Json } from "@/types/generated/supabase";
import {
  FEEDBACK_EMAIL_TEMPLATE,
  FEEDBACK_HOUR_MS,
  FEEDBACK_VIEWER_HOUR_LIMIT,
} from "../feedbackPolicy";

export type SubmitPublicFeedbackInput = {
  workspaceId: string;
  linkId: string;
  resourceType: Database["public"]["Enums"]["resource_type"];
  resourceId: string;
  /** The parsed submission: { message }. */
  submission: unknown;
  /** The link's "Allow feedback" switch. */
  showFeedback: boolean;
  /**
   * The viewer's verified email (from the signed email cookie or the link's
   * allowlist), never the email the browser sent.
   */
  verifiedEmail: string | null;
  /** True only when the link collects emails and the viewer verified theirs. */
  collectEmailForAnalytics: boolean;
  /**
   * Who is sending, for the per-viewer limit: the verified email, otherwise
   * the anonymous viewer id. Only a hash of it is stored.
   */
  viewerKey: string;
};

export type SubmitPublicFeedbackResult =
  | { ok: true; feedbackId: string }
  | { ok: false; status: 403; code: "FEEDBACK_DISABLED" }
  | { ok: false; status: 429; code: "FEEDBACK_RATE_LIMITED" };

const FEEDBACK_VIEWER_BUCKET = "feedback_viewer";

const toJson = (value: unknown): Json => {
  try {
    const jsonString = JSON.stringify(value);
    if (jsonString === undefined) {
      return null;
    }
    return JSON.parse(jsonString) as Json;
  } catch {
    return null;
  }
};

/**
 * Saves one viewer's feedback for the public events route, which has already
 * checked the viewer's access to the link. Refuses it while the link has
 * feedback off and after five from one viewer on one link in an hour, keeps
 * the sender's email only when the link collects verified emails, and queues
 * the 'feedback-received' email. Throws when the feedback could not be saved.
 */
export async function submitPublicFeedback(
  client: SupabaseClient<Database>,
  input: SubmitPublicFeedbackInput,
): Promise<SubmitPublicFeedbackResult> {
  if (!input.showFeedback) {
    return { ok: false, status: 403, code: "FEEDBACK_DISABLED" };
  }

  const limit = await consumeRateLimit(client, {
    bucket: FEEDBACK_VIEWER_BUCKET,
    identifier: `${input.linkId}:${hashRateLimitIdentifier(input.viewerKey)}`,
    limit: FEEDBACK_VIEWER_HOUR_LIMIT,
    windowSeconds: FEEDBACK_HOUR_MS / 1000,
  });
  if (!limit.allowed) {
    return { ok: false, status: 429, code: "FEEDBACK_RATE_LIMITED" };
  }

  const viewerEmail =
    input.collectEmailForAnalytics && input.verifiedEmail
      ? input.verifiedEmail.trim().toLowerCase()
      : null;

  const { data, error } = await client
    .from("feedback")
    .insert({
      workspace_id: input.workspaceId,
      link_id: input.linkId,
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      submission: toJson(
        sanitizePublicFeedbackSubmission(input.submission, {
          collectEmailForAnalytics: input.collectEmailForAnalytics,
          verifiedEmail: input.verifiedEmail,
        }),
      ),
      form_schema: null,
      viewer_email: viewerEmail,
    })
    .select("id")
    .single();
  if (error || !data) {
    throw new Error("Failed to record feedback");
  }

  // The email follows from the queue; feedback is kept even if queueing fails.
  const { error: enqueueError } = await client.rpc(
    "enqueue_lifecycle_email_job",
    {
      p_email_key: FEEDBACK_EMAIL_TEMPLATE,
      p_workspace_id: input.workspaceId,
      p_dedupe_key: `${FEEDBACK_EMAIL_TEMPLATE}:${input.linkId}:${data.id}`,
      p_payload: { feedbackId: data.id },
    },
  );
  if (enqueueError) {
    console.error("[feedback] failed to queue the feedback email", {
      feedbackId: data.id,
      error: enqueueError,
    });
  }

  return { ok: true, feedbackId: data.id };
}
