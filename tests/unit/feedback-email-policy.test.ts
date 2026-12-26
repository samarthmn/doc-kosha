import assert from "node:assert/strict";
import test from "node:test";

import type {
  FeedbackDeliveryDependencies,
  FeedbackEmailLink,
  FeedbackEmailRecord,
} from "@/modules/feedback/server/feedbackDelivery";

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
});

const delivery = import("@/modules/feedback/server/feedbackDelivery");
const policy = import("@/modules/feedback/feedbackPolicy");

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-12-13T12:00:00.000Z");

const OWNER_ID = "10000000-0000-4000-8000-000000000001";
const TEAMMATE_ID = "10000000-0000-4000-8000-000000000002";
const WORKSPACE_ID = "20000000-0000-4000-8000-000000000001";
const LINK_ID = "30000000-0000-4000-8000-000000000001";
const DOCUMENT_ID = "60000000-0000-4000-8000-000000000001";
const FEEDBACK_ID = "70000000-0000-4000-8000-000000000001";

const EMAILS: Record<string, string> = {
  [OWNER_ID]: "owner@example.test",
  [TEAMMATE_ID]: "teammate@example.test",
};

const feedback: FeedbackEmailRecord = {
  id: FEEDBACK_ID,
  workspaceId: WORKSPACE_ID,
  linkId: LINK_ID,
  resourceType: "document",
  resourceId: DOCUMENT_ID,
  message: "Page 3 is <b>wrong</b>.\nPlease fix.",
  viewerEmail: "jamie@example.com",
  createdAt: new Date("2026-12-13T11:58:00.000Z"),
};

const teammateLink: FeedbackEmailLink = {
  id: LINK_ID,
  workspaceId: WORKSPACE_ID,
  name: "Investor link",
  createdBy: TEAMMATE_ID,
  showFeedback: true,
  documentId: DOCUMENT_ID,
  dataRoomId: null,
};

type SentEmail = {
  toEmail: string;
  subject: string;
  text: string;
  html: string;
};
type Claim = Parameters<FeedbackDeliveryDependencies["claim"]>[0];
type CountArgs = Parameters<
  FeedbackDeliveryDependencies["countLinkFeedbackEmailsSince"]
>[0];

const fixture = (
  overrides: Partial<FeedbackDeliveryDependencies> = {},
  data: { feedback?: FeedbackEmailRecord; link?: FeedbackEmailLink } = {},
) => {
  const sent: SentEmail[] = [];
  const claims: Claim[] = [];
  const counts: CountArgs[] = [];
  const deps: FeedbackDeliveryDependencies = {
    now: () => NOW,
    loadFeedback: async () => data.feedback ?? feedback,
    loadLink: async () => data.link ?? teammateLink,
    countLinkFeedbackEmailsSince: async (args) => {
      counts.push(args);
      return 0;
    },
    hasEntitlement: async () => true,
    loadWorkspace: async () => ({ name: "Acme Capital", createdBy: OWNER_ID }),
    mayOpenLinkTarget: async () => true,
    loadUserEmail: async (userId) => EMAILS[userId] ?? null,
    loadSubject: async () => ({
      resourceType: "document",
      documentTitle: "Q3 Investor Update",
      analyticsUrl: `http://localhost:3000/documents/view/${DOCUMENT_ID}/analytics`,
    }),
    claim: async (args) => {
      claims.push(args);
      return { claimed: true, id: `delivery-${claims.length}`, token: "lease" };
    },
    send: async (args) => {
      sent.push({
        toEmail: args.toEmail,
        subject: args.subject,
        text: args.text,
        html: args.html,
      });
      return true;
    },
    ...overrides,
  };
  return { deps, sent, claims, counts };
};

test("feedback emails go while feedback is on, at most five per link per hour", async () => {
  const {
    decideFeedbackEmail,
    FEEDBACK_EMAIL_LINK_HOUR_LIMIT,
    FEEDBACK_VIEWER_HOUR_LIMIT,
  } = await policy;

  assert.equal(FEEDBACK_EMAIL_LINK_HOUR_LIMIT, 5);
  assert.equal(FEEDBACK_VIEWER_HOUR_LIMIT, 5);
  assert.equal(
    decideFeedbackEmail({ showFeedback: true, linkEmailsLastHour: 0 }),
    "send",
  );
  assert.equal(
    decideFeedbackEmail({ showFeedback: true, linkEmailsLastHour: 4 }),
    "send",
  );
  assert.deepEqual(
    decideFeedbackEmail({ showFeedback: true, linkEmailsLastHour: 5 }),
    { skip: "link_hour_limit" },
  );
  assert.deepEqual(
    decideFeedbackEmail({ showFeedback: false, linkEmailsLastHour: 0 }),
    { skip: "feedback_off" },
  );
});

test("the hour's count is one per feedback, whoever received it", async () => {
  const { countFeedbackEmails } = await policy;
  const key = (feedbackId: string, userId: string) =>
    `feedback-received:${LINK_ID}:${feedbackId}:${userId}`;

  assert.equal(
    countFeedbackEmails(
      [
        key("a", OWNER_ID),
        key("a", TEAMMATE_ID),
        key("b", OWNER_ID),
        key("c", TEAMMATE_ID),
        key(FEEDBACK_ID, OWNER_ID),
        null,
        "feedback-received:malformed",
      ],
      FEEDBACK_ID,
    ),
    3,
  );
  assert.equal(countFeedbackEmails([], FEEDBACK_ID), 0);
});

test("one feedback emails the link's creator and the workspace's creator once each", async () => {
  const { deliverFeedbackEmail } = await delivery;
  const { deps, sent, claims, counts } = fixture();

  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, deps), "sent");

  assert.deepEqual(
    sent.map((email) => email.toEmail),
    ["teammate@example.test", "owner@example.test"],
  );
  assert.deepEqual(
    claims.map((claim) => [claim.template, claim.userId, claim.dedupeKey]),
    [
      [
        "feedback-received",
        TEAMMATE_ID,
        `feedback-received:${LINK_ID}:${FEEDBACK_ID}:${TEAMMATE_ID}`,
      ],
      [
        "feedback-received",
        OWNER_ID,
        `feedback-received:${LINK_ID}:${FEEDBACK_ID}:${OWNER_ID}`,
      ],
    ],
  );
  assert.deepEqual(counts, [
    {
      linkId: LINK_ID,
      since: new Date(NOW.getTime() - HOUR),
      excludeFeedbackId: FEEDBACK_ID,
    },
  ]);

  const [email] = sent;
  assert.equal(
    email?.subject,
    "jamie@example.com left feedback on Q3 Investor Update",
  );
  assert.match(email?.text ?? "", /Page 3 is <b>wrong<\/b>\.\nPlease fix\./);
  assert.match(email?.text ?? "", /Link: Investor link/);
  assert.match(
    email?.text ?? "",
    new RegExp(
      `View feedback: http://localhost:3000/documents/view/${DOCUMENT_ID}/analytics`,
    ),
  );
  // The message is the viewer's own text: escaped, its line breaks kept.
  assert.match(
    email?.html ?? "",
    /Page 3 is &lt;b&gt;wrong&lt;\/b&gt;\.<br>Please fix\./,
  );
  assert.doesNotMatch(email?.html ?? "", /<b>wrong<\/b>/);
  assert.match(email?.text ?? "", /turn off Allow feedback/);
});

test("a sixth feedback email for one link within an hour is skipped; the feedback waits in analytics", async () => {
  const { deliverFeedbackEmail } = await delivery;
  const { deps, sent, claims } = fixture({
    countLinkFeedbackEmailsSince: async () => 5,
  });

  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, deps), "skipped");
  assert.equal(claims.length, 0);
  assert.equal(sent.length, 0);

  const fifth = fixture({ countLinkFeedbackEmailsSince: async () => 4 });
  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, fifth.deps), "sent");
});

test("no email once the link's feedback is off, for a deleted link, or without the plan", async () => {
  const { deliverFeedbackEmail } = await delivery;

  const off = fixture({}, { link: { ...teammateLink, showFeedback: false } });
  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, off.deps), "skipped");
  assert.equal(off.sent.length, 0);

  const deleted = fixture({}, { feedback: { ...feedback, linkId: null } });
  assert.equal(
    await deliverFeedbackEmail(FEEDBACK_ID, deleted.deps),
    "skipped",
  );

  const gone = fixture({ loadFeedback: async () => null });
  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, gone.deps), "skipped");

  const otherWorkspace = fixture(
    {},
    {
      link: {
        ...teammateLink,
        workspaceId: "20000000-0000-4000-8000-000000000009",
      },
    },
  );
  assert.equal(
    await deliverFeedbackEmail(FEEDBACK_ID, otherWorkspace.deps),
    "skipped",
  );

  const lapsed = fixture({ hasEntitlement: async () => false });
  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, lapsed.deps), "skipped");
  assert.equal(lapsed.sent.length, 0);
});

test("without a collected email the sender is 'Someone'", async () => {
  const { deliverFeedbackEmail } = await delivery;
  const { deps, sent } = fixture(
    {},
    { feedback: { ...feedback, viewerEmail: null } },
  );

  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, deps), "sent");
  assert.equal(sent[0]?.subject, "Someone left feedback on Q3 Investor Update");
  assert.match(sent[0]?.text ?? "", /Who: Someone/);
});

test("room feedback names the room and the file", async () => {
  const { deliverFeedbackEmail } = await delivery;
  const { deps, sent } = fixture(
    {
      loadSubject: async () => ({
        resourceType: "data_room",
        dataRoomName: "Series A Room",
        fileName: "Cap table.xlsx",
        analyticsUrl: "http://localhost:3000/data-rooms/room/analytics",
      }),
    },
    {
      link: {
        ...teammateLink,
        documentId: null,
        dataRoomId: "90000000-0000-4000-8000-000000000001",
      },
    },
  );

  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, deps), "sent");
  assert.equal(
    sent[0]?.subject,
    "jamie@example.com left feedback on Series A Room",
  );
  assert.match(sent[0]?.text ?? "", /Data room: Series A Room/);
  assert.match(sent[0]?.text ?? "", /File: Cap table\.xlsx/);
});

test("one recipient: the link's creator who also created the workspace", async () => {
  const { deliverFeedbackEmail } = await delivery;
  const { deps, sent } = fixture(
    {},
    { link: { ...teammateLink, createdBy: OWNER_ID } },
  );

  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, deps), "sent");
  assert.deepEqual(
    sent.map((email) => email.toEmail),
    ["owner@example.test"],
  );
  assert.match(
    sent[0]?.text ?? "",
    /you created this link and the workspace Acme Capital/,
  );
});

test("a recipient not yet emailed makes the job retry; one already emailed is not emailed again", async () => {
  const { deliverFeedbackEmail } = await delivery;

  const failing = fixture({ send: async () => false });
  await assert.rejects(deliverFeedbackEmail(FEEDBACK_ID, failing.deps));

  const retried = fixture({
    claim: async (args) =>
      args.userId === TEAMMATE_ID
        ? { claimed: false, reason: "sent" }
        : { claimed: true, id: "delivery-2", token: "lease" },
  });
  assert.equal(await deliverFeedbackEmail(FEEDBACK_ID, retried.deps), "sent");
  assert.deepEqual(
    retried.sent.map((email) => email.toEmail),
    ["owner@example.test"],
  );

  const busy = fixture({
    claim: async () => ({ claimed: false, reason: "in_progress" }),
  });
  await assert.rejects(deliverFeedbackEmail(FEEDBACK_ID, busy.deps));
});
