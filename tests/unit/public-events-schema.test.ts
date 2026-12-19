import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/types/generated/supabase";

const LINK_ID = "30000000-0000-4000-8000-000000000001";
const OTHER_LINK_ID = "30000000-0000-4000-8000-000000000002";
const DOCUMENT_ID = "60000000-0000-4000-8000-000000000001";
const WORKSPACE_ID = "20000000-0000-4000-8000-000000000001";
const FEEDBACK_ID = "70000000-0000-4000-8000-000000000001";

const readSource = (file: string): string =>
  readFileSync(path.join(process.cwd(), file), "utf8");

test("a Q&A submission is refused; events and feedback still parse", async () => {
  const { PublicEventsRequestSchema } = await import("@/lib/validators/events");

  assert.equal(
    PublicEventsRequestSchema.safeParse({
      kind: "qa",
      linkId: LINK_ID,
      resourceId: DOCUMENT_ID,
      resourceType: "document",
      question: "Can we share this with counsel?",
    }).success,
    false,
  );

  const feedback = PublicEventsRequestSchema.safeParse({
    kind: "feedback",
    linkId: LINK_ID,
    resourceId: DOCUMENT_ID,
    resourceType: "document",
    submission: { message: "  Useful document  ", email: "spoof@example.com" },
  });
  assert.equal(feedback.success, true);
  assert.equal(feedback.data?.kind, "feedback");
  // The browser's email is never kept: only the verified one is, server-side.
  assert.deepEqual(
    feedback.data?.kind === "feedback" ? feedback.data.submission : null,
    { message: "Useful document" },
  );

  const event = PublicEventsRequestSchema.safeParse({
    kind: "event",
    linkId: LINK_ID,
    resourceId: DOCUMENT_ID,
    event: "page_view",
    pageNumber: 2,
    durationMs: 1_000,
  });
  assert.equal(event.success, true);
  assert.equal(event.data?.resourceType, "document");
});

test("feedback needs a message", async () => {
  const { PublicEventsRequestSchema } = await import("@/lib/validators/events");
  for (const submission of [{}, { message: "   " }, { message: 42 }, "text"]) {
    assert.equal(
      PublicEventsRequestSchema.safeParse({
        kind: "feedback",
        linkId: LINK_ID,
        resourceId: DOCUMENT_ID,
        submission,
      }).success,
      false,
      JSON.stringify(submission),
    );
  }
});

type RpcCall = { name: string; args: Record<string, unknown> };

// The service client the events route hands to submitPublicFeedback: a real
// fixed-window counter per bucket, identifier and window, and a feedback
// table that records what was inserted.
const fakeServiceClient = (
  options: { enqueueFails?: boolean; insertFails?: boolean } = {},
) => {
  const counters = new Map<string, number>();
  const rpcCalls: RpcCall[] = [];
  const inserts: Array<Record<string, unknown>> = [];
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === "record_rate_limit_attempt") {
        const key = `${args.p_bucket}|${args.p_identifier}|${args.p_window_start}`;
        const count = (counters.get(key) ?? 0) + Number(args.p_increment ?? 1);
        counters.set(key, count);
        return { data: count, error: null };
      }
      if (name === "enqueue_lifecycle_email_job") {
        return options.enqueueFails
          ? { data: null, error: { message: "queue down" } }
          : { data: "80000000-0000-4000-8000-000000000001", error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    },
    from: (table: string) => {
      assert.equal(table, "feedback");
      return {
        insert: (row: Record<string, unknown>) => {
          inserts.push(row);
          return {
            select: () => ({
              single: async () =>
                options.insertFails
                  ? { data: null, error: { message: "insert failed" } }
                  : { data: { id: FEEDBACK_ID }, error: null },
            }),
          };
        },
      };
    },
  };
  return {
    client: client as unknown as SupabaseClient<Database>,
    rpcCalls,
    inserts,
  };
};

const baseInput = {
  workspaceId: WORKSPACE_ID,
  linkId: LINK_ID,
  resourceType: "document" as const,
  resourceId: DOCUMENT_ID,
  submission: { message: "Useful document" },
  showFeedback: true,
  verifiedEmail: null,
  collectEmailForAnalytics: false,
  viewerKey: "anonymous-viewer-1",
};

test("feedback is refused with 403 FEEDBACK_DISABLED when the link has it off", async () => {
  const { submitPublicFeedback } =
    await import("@/modules/feedback/server/submitFeedback");
  const { client, rpcCalls, inserts } = fakeServiceClient();

  const result = await submitPublicFeedback(client, {
    ...baseInput,
    showFeedback: false,
  });

  assert.deepEqual(result, {
    ok: false,
    status: 403,
    code: "FEEDBACK_DISABLED",
  });
  assert.equal(inserts.length, 0);
  assert.equal(rpcCalls.length, 0, "a refusal uses none of the viewer's five");
});

test("a sixth submission from one viewer on one link within the hour gives 429", async () => {
  const { submitPublicFeedback } =
    await import("@/modules/feedback/server/submitFeedback");
  const { client, rpcCalls, inserts } = fakeServiceClient();

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await submitPublicFeedback(client, baseInput);
    assert.deepEqual(
      result,
      { ok: true, feedbackId: FEEDBACK_ID },
      `#${attempt}`,
    );
  }
  assert.deepEqual(await submitPublicFeedback(client, baseInput), {
    ok: false,
    status: 429,
    code: "FEEDBACK_RATE_LIMITED",
  });
  assert.equal(inserts.length, 5);

  const limits = rpcCalls.filter(
    (call) => call.name === "record_rate_limit_attempt",
  );
  assert.equal(limits.length, 6);
  for (const call of limits) {
    assert.equal(call.args.p_bucket, "feedback_viewer");
    // Keyed on the link and a hash of the viewer, never the raw viewer key.
    assert.match(
      String(call.args.p_identifier),
      new RegExp(`^${LINK_ID}:[a-f0-9]{64}$`),
    );
    assert.ok(!String(call.args.p_identifier).includes("anonymous-viewer-1"));
    const windowStart = new Date(String(call.args.p_window_start));
    assert.equal(windowStart.getTime() % 3_600_000, 0, "hour windows");
  }

  // Another viewer, or the same viewer on another link, is not held back.
  assert.equal(
    (
      await submitPublicFeedback(client, {
        ...baseInput,
        viewerKey: "anonymous-viewer-2",
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await submitPublicFeedback(client, {
        ...baseInput,
        linkId: OTHER_LINK_ID,
      })
    ).ok,
    true,
  );
});

test("viewer_email is stored only from the verified email, on links that collect emails", async () => {
  const { submitPublicFeedback } =
    await import("@/modules/feedback/server/submitFeedback");

  // The link collects emails and the viewer verified theirs: the verified
  // email is kept, whatever the browser sent.
  const collected = fakeServiceClient();
  await submitPublicFeedback(collected.client, {
    ...baseInput,
    submission: { message: "Useful document", email: "spoofed@example.com" },
    verifiedEmail: "Verified@Example.com",
    collectEmailForAnalytics: true,
  });
  assert.equal(collected.inserts[0]?.viewer_email, "verified@example.com");
  assert.deepEqual(collected.inserts[0]?.submission, {
    message: "Useful document",
    email: "verified@example.com",
  });

  // The link does not collect emails: nothing is kept, even when verified.
  const notCollected = fakeServiceClient();
  await submitPublicFeedback(notCollected.client, {
    ...baseInput,
    submission: { message: "Private viewer feedback", email: "v@example.com" },
    verifiedEmail: "v@example.com",
    collectEmailForAnalytics: false,
  });
  assert.equal(notCollected.inserts[0]?.viewer_email, null);
  assert.deepEqual(notCollected.inserts[0]?.submission, {
    message: "Private viewer feedback",
  });

  // A link that collects emails but no verified email: nothing is kept.
  const unverified = fakeServiceClient();
  await submitPublicFeedback(unverified.client, {
    ...baseInput,
    submission: { message: "Hello", email: "typed@example.com" },
    verifiedEmail: null,
    collectEmailForAnalytics: true,
  });
  assert.equal(unverified.inserts[0]?.viewer_email, null);
  assert.deepEqual(unverified.inserts[0]?.submission, { message: "Hello" });

  assert.deepEqual(
    {
      workspace_id: collected.inserts[0]?.workspace_id,
      link_id: collected.inserts[0]?.link_id,
      resource_type: collected.inserts[0]?.resource_type,
      resource_id: collected.inserts[0]?.resource_id,
      form_schema: collected.inserts[0]?.form_schema,
    },
    {
      workspace_id: WORKSPACE_ID,
      link_id: LINK_ID,
      resource_type: "document",
      resource_id: DOCUMENT_ID,
      form_schema: null,
    },
  );
});

test("each saved feedback queues one feedback-received email; a queue failure keeps the feedback", async () => {
  const { submitPublicFeedback } =
    await import("@/modules/feedback/server/submitFeedback");

  const queued = fakeServiceClient();
  await submitPublicFeedback(queued.client, baseInput);
  const enqueue = queued.rpcCalls.filter(
    (call) => call.name === "enqueue_lifecycle_email_job",
  );
  assert.deepEqual(
    enqueue.map((call) => call.args),
    [
      {
        p_email_key: "feedback-received",
        p_workspace_id: WORKSPACE_ID,
        p_dedupe_key: `feedback-received:${LINK_ID}:${FEEDBACK_ID}`,
        p_payload: { feedbackId: FEEDBACK_ID },
      },
    ],
  );

  const queueDown = fakeServiceClient({ enqueueFails: true });
  assert.deepEqual(await submitPublicFeedback(queueDown.client, baseInput), {
    ok: true,
    feedbackId: FEEDBACK_ID,
  });

  const insertFails = fakeServiceClient({ insertFails: true });
  await assert.rejects(submitPublicFeedback(insertFails.client, baseInput));
  assert.equal(
    insertFails.rpcCalls.filter(
      (call) => call.name === "enqueue_lifecycle_email_job",
    ).length,
    0,
  );
});

test("the events route has no Q&A path and saves feedback through the feedback rules", () => {
  const route = readSource("src/app/api/public/events/handler.ts");
  assert.doesNotMatch(route, /from\("qas"\)/);
  assert.doesNotMatch(route, /PublicSubmissionKind\.Qa/);
  assert.match(route, /submitPublicFeedback\(/);
  assert.doesNotMatch(route, /from\("feedback"\)/);
  // Both link lookups (document and data room) read the feedback switch, on
  // the legacy path and in the shared access decision.
  for (const gates of [
    readSource("src/app/api/public/events/legacy.ts"),
    readSource("src/modules/public-links/server/accessViewerOperations.ts"),
  ]) {
    assert.ok((gates.match(/\bshow_feedback\b/g) ?? []).length >= 2);
  }
});
