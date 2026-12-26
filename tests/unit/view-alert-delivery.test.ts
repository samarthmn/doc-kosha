import assert from "node:assert/strict";
import test from "node:test";

import type {
  ViewAlertDeliveryDependencies,
  ViewAlertLink,
  ViewAlertVisit,
} from "@/modules/view-alerts/server/viewAlertDelivery";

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

const delivery = import("@/modules/view-alerts/server/viewAlertDelivery");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date("2026-12-12T12:00:00.000Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

const OWNER_ID = "10000000-0000-4000-8000-000000000001";
const TEAMMATE_ID = "10000000-0000-4000-8000-000000000002";
const WORKSPACE_ID = "20000000-0000-4000-8000-000000000001";
const LINK_ID = "30000000-0000-4000-8000-000000000001";
const VISIT_ID = "40000000-0000-4000-8000-000000000001";
const SESSION_ID = "50000000-0000-4000-8000-000000000001";

const EMAILS: Record<string, string> = {
  [OWNER_ID]: "owner@example.test",
  [TEAMMATE_ID]: "teammate@example.test",
};

const finishedVisit: ViewAlertVisit = {
  id: VISIT_ID,
  workspaceId: WORKSPACE_ID,
  linkId: LINK_ID,
  resourceType: "document",
  sessionId: SESSION_ID,
  viewerKeyHash: "a".repeat(64),
  viewerEmail: "jamie@example.com",
  startedAt: ago(10 * MINUTE),
  lastSeenAt: ago(5 * MINUTE),
  readingMs: 270_000,
  filesOpened: [],
  alertSentAt: null,
  visitNumber: 1,
};

const teammateLink: ViewAlertLink = {
  id: LINK_ID,
  workspaceId: WORKSPACE_ID,
  name: "Investor link",
  createdBy: TEAMMATE_ID,
  emailNotify: true,
  collectEmailForAnalytics: true,
  documentId: "60000000-0000-4000-8000-000000000001",
  dataRoomId: null,
};

type SentEmail = { toEmail: string; subject: string; text: string };
type Claim = Parameters<ViewAlertDeliveryDependencies["claim"]>[0];
type VisitClaim = Parameters<
  ViewAlertDeliveryDependencies["claimVisitAlert"]
>[0];

const fixture = (
  overrides: Partial<ViewAlertDeliveryDependencies> = {},
  data: { visit?: ViewAlertVisit; link?: ViewAlertLink } = {},
) => {
  const sent: SentEmail[] = [];
  const claims: Claim[] = [];
  const visitClaims: VisitClaim[] = [];
  // The order of the visit claim and the per-recipient email claims.
  const steps: string[] = [];
  const marked: Array<{ visitId: string; at: Date }> = [];
  const countSince: Date[] = [];
  const deps: ViewAlertDeliveryDependencies = {
    now: () => NOW,
    quietMs: 2 * MINUTE,
    loadVisit: async () => data.visit ?? finishedVisit,
    loadLink: async () => data.link ?? teammateLink,
    findLastViewerAlertAt: async () => null,
    countLinkAlertsSince: async (_linkId, since) => {
      countSince.push(since);
      return 0;
    },
    hasEntitlement: async () => true,
    loadWorkspace: async () => ({ name: "Acme Capital", createdBy: OWNER_ID }),
    mayOpenLinkTarget: async () => true,
    loadUserEmail: async (userId) => EMAILS[userId] ?? null,
    loadSubject: async () => ({
      resourceType: "document",
      documentTitle: "Q3 Investor Update",
      analyticsUrl: "http://localhost:3000/documents/view/doc/analytics",
    }),
    claimVisitAlert: async (args) => {
      visitClaims.push(args);
      steps.push("visit");
      return "claimed";
    },
    claim: async (args) => {
      claims.push(args);
      steps.push(`email:${args.userId}`);
      return { claimed: true, id: `delivery-${claims.length}`, token: "lease" };
    },
    send: async (args) => {
      sent.push({
        toEmail: args.toEmail,
        subject: args.subject,
        text: args.text,
      });
      return true;
    },
    markAlertSent: async (visitId, at) => {
      marked.push({ visitId, at });
    },
    ...overrides,
  };
  return { deps, sent, claims, visitClaims, steps, marked, countSince };
};

test("a finished visit emails the link's creator and the workspace's creator once each", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, sent, claims, marked, countSince } = fixture();

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "sent");

  assert.deepEqual(
    sent.map((email) => email.toEmail),
    ["teammate@example.test", "owner@example.test"],
  );
  assert.deepEqual(
    claims.map((claim) => [claim.template, claim.userId, claim.dedupeKey]),
    [
      [
        "view-alert",
        TEAMMATE_ID,
        `view-alert:${LINK_ID}:${SESSION_ID}:${TEAMMATE_ID}`,
      ],
      [
        "view-alert",
        OWNER_ID,
        `view-alert:${LINK_ID}:${SESSION_ID}:${OWNER_ID}`,
      ],
    ],
  );
  assert.match(sent[0].text, /because you created this link/);
  assert.match(sent[1].text, /because you created the workspace Acme Capital/);
  assert.deepEqual(marked, [{ visitId: VISIT_ID, at: NOW }]);
  // Today's caps count the last hour and the last day.
  assert.deepEqual(
    countSince.map((since) => NOW.getTime() - since.getTime()).sort(),
    [HOUR, 24 * HOUR].sort(),
  );
});

test("a link made by the workspace's creator sends that person one email", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, sent } = fixture(
    {},
    { link: { ...teammateLink, createdBy: OWNER_ID } },
  );

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "sent");
  assert.deepEqual(
    sent.map((email) => email.toEmail),
    ["owner@example.test"],
  );
  assert.match(
    sent[0].text,
    /because you created this link and the workspace Acme Capital/,
  );
});

test("a link creator who may no longer open what it shares gets no alert", async () => {
  const { deliverViewAlert } = await delivery;
  const checked: unknown[] = [];
  const { deps, sent } = fixture({
    mayOpenLinkTarget: async (link, userId) => {
      checked.push([link.documentId, link.dataRoomId, userId]);
      return false;
    },
  });

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "sent");
  assert.deepEqual(checked, [
    [teammateLink.documentId, teammateLink.dataRoomId, teammateLink.createdBy],
  ]);
  assert.deepEqual(
    sent.map((email) => email.toEmail),
    ["owner@example.test"],
  );
});

test("a visit that is still active is deferred and sends nothing", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, sent, marked } = fixture(
    {},
    { visit: { ...finishedVisit, lastSeenAt: ago(30_000) } },
  );

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "deferred");
  assert.equal(sent.length, 0);
  assert.equal(marked.length, 0);
});

test("the toggle and the entitlement are checked again at send time", async () => {
  const { deliverViewAlert } = await delivery;

  const toggleOff = fixture(
    {},
    { link: { ...teammateLink, emailNotify: false } },
  );
  assert.equal(await deliverViewAlert(VISIT_ID, toggleOff.deps), "skipped");
  assert.equal(toggleOff.claims.length, 0);

  const noEntitlement = fixture({ hasEntitlement: async () => false });
  assert.equal(await deliverViewAlert(VISIT_ID, noEntitlement.deps), "skipped");
  assert.equal(noEntitlement.claims.length, 0);
  assert.equal(noEntitlement.marked.length, 0);
});

test("the viewer's email appears only while the link collects emails", async () => {
  const { deliverViewAlert } = await delivery;

  const collecting = fixture();
  await deliverViewAlert(VISIT_ID, collecting.deps);
  assert.ok(collecting.sent[0].text.includes("jamie@example.com"));

  const notCollecting = fixture(
    {},
    { link: { ...teammateLink, collectEmailForAnalytics: false } },
  );
  await deliverViewAlert(VISIT_ID, notCollecting.deps);
  for (const email of notCollecting.sent) {
    assert.ok(!email.text.includes("jamie@example.com"));
    assert.ok(!email.subject.includes("jamie@example.com"));
    assert.ok(email.text.includes("Someone"));
  }
});

test("an alert for the same viewer within the hour skips this visit", async () => {
  const { deliverViewAlert } = await delivery;
  const lookups: unknown[] = [];
  const { deps, sent } = fixture({
    findLastViewerAlertAt: async (args) => {
      lookups.push(args);
      return ago(30 * MINUTE);
    },
  });

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "skipped");
  assert.equal(sent.length, 0);
  assert.deepEqual(lookups, [
    {
      linkId: LINK_ID,
      viewerKeyHash: finishedVisit.viewerKeyHash,
      excludeVisitId: VISIT_ID,
    },
  ]);
});

test("a visit already alerted, or gone, sends nothing", async () => {
  const { deliverViewAlert } = await delivery;

  const alerted = fixture(
    {},
    { visit: { ...finishedVisit, alertSentAt: ago(MINUTE) } },
  );
  assert.equal(await deliverViewAlert(VISIT_ID, alerted.deps), "sent");
  assert.equal(alerted.claims.length, 0);

  const gone = fixture({ loadVisit: async () => null });
  assert.equal(await deliverViewAlert(VISIT_ID, gone.deps), "skipped");
  assert.equal(gone.claims.length, 0);

  const linkGone = fixture({ loadLink: async () => null });
  assert.equal(await deliverViewAlert(VISIT_ID, linkGone.deps), "skipped");
  assert.equal(linkGone.claims.length, 0);
});

test("a failed send throws so the queue retries, and the visit stays unmarked", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, marked } = fixture({ send: async () => false });

  await assert.rejects(deliverViewAlert(VISIT_ID, deps));
  assert.equal(marked.length, 0);
});

test("a retry skips recipients already emailed and waits for one still being sent", async () => {
  const { deliverViewAlert } = await delivery;

  const retry = fixture({
    claim: async (args) =>
      args.userId === TEAMMATE_ID
        ? { claimed: false, reason: "sent" }
        : { claimed: true, id: "delivery", token: "lease" },
  });
  assert.equal(await deliverViewAlert(VISIT_ID, retry.deps), "sent");
  assert.deepEqual(
    retry.sent.map((email) => email.toEmail),
    ["owner@example.test"],
  );
  assert.equal(retry.marked.length, 1);

  const busy = fixture({
    claim: async () => ({ claimed: false, reason: "in_progress" }),
  });
  await assert.rejects(deliverViewAlert(VISIT_ID, busy.deps));
  assert.equal(busy.marked.length, 0);
});

// Review round 1 (G5): the database decides last, one claim at a time per
// link, whether the visit's alert may go out.
test("the visit's alert is claimed once, after the recipients are known and before any email", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, visitClaims, steps } = fixture();

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "sent");
  assert.deepEqual(visitClaims, [
    { visitId: VISIT_ID, at: NOW, lastSeenAt: finishedVisit.lastSeenAt },
  ]);
  assert.deepEqual(steps, [
    "visit",
    `email:${TEAMMATE_ID}`,
    `email:${OWNER_ID}`,
  ]);
});

test("an alert the database holds back (viewer or link limit) sends nothing", async () => {
  const { deliverViewAlert } = await delivery;
  for (const outcome of [
    "viewer_limit",
    "link_hour_limit",
    "link_day_limit",
    "missing",
  ] as const) {
    const { deps, sent, claims, marked } = fixture({
      claimVisitAlert: async () => outcome,
    });
    assert.equal(await deliverViewAlert(VISIT_ID, deps), "skipped", outcome);
    assert.equal(claims.length, 0, outcome);
    assert.equal(sent.length, 0, outcome);
    assert.equal(marked.length, 0, outcome);
  }
});

test("a visit seen again before the claim waits for the next quiet period", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, sent, claims, marked } = fixture({
    claimVisitAlert: async () => "active",
  });

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "deferred");
  assert.equal(claims.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(marked.length, 0);
});

// Review round 1 (F2, ruling R24): a later visit in the same tab has its own
// delivery keys, so the first visit's emails do not stand in for it.
test("a repeat visit in the same session emails under its own delivery keys", async () => {
  const { deliverViewAlert } = await delivery;
  const { deps, sent, claims } = fixture(
    {},
    { visit: { ...finishedVisit, visitNumber: 2 } },
  );

  assert.equal(await deliverViewAlert(VISIT_ID, deps), "sent");
  assert.equal(sent.length, 2);
  assert.deepEqual(
    claims.map((claim) => claim.dedupeKey),
    [
      `view-alert:${LINK_ID}:${SESSION_ID}:2:${TEAMMATE_ID}`,
      `view-alert:${LINK_ID}:${SESSION_ID}:2:${OWNER_ID}`,
    ],
  );
});
