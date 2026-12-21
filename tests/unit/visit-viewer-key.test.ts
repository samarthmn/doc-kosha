import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// Review round 1 (G1, F3): a room link that does not collect emails sends one
// view alert per viewer per hour. The visit's viewer key is scoped to the
// link, so the room page and every file in the room share it, from the very
// first request on.

Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-anon-key",
  NEXT_PUBLIC_APP_URL: "https://dockosha.com",
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "test-google-client-id",
  R2_ENDPOINT: "https://example.r2.cloudflarestorage.com",
  R2_ACCESS_KEY_ID: "test-r2-access-key",
  R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
  SMTP_HOST: "localhost",
  SENDER_EMAIL: "sender@example.com",
  NOTIFICATION_SENDER_EMAIL: "notifications@example.com",
  FOUNDER_SENDER_EMAIL: "founder@example.com",
  COOKIE_SECRET: "01234567890123456789012345678901",
});

const visits = () => import("@/modules/view-alerts/server/visits");
const policy = () => import("@/modules/view-alerts/viewAlertPolicy");

const LINK = "7a000000-0000-4000-8000-000000000023";
const OTHER_LINK = "7a000000-0000-4000-8000-000000000021";
const MINUTE = 60_000;

type CookieOptions = {
  httpOnly: boolean;
  secure: boolean;
  sameSite: "lax";
  maxAge: number;
  path: string;
};

/** One browser's cookies, as the events route sees them on a request. */
const browser = (from?: Map<string, string>) => {
  const store = new Map<string, string>(from);
  const options = new Map<string, CookieOptions>();
  return {
    store,
    options,
    get: (name: string) =>
      store.has(name) ? { value: store.get(name)! } : undefined,
    set: (name: string, value: string, cookieOptions: CookieOptions) => {
      store.set(name, value);
      options.set(name, cookieOptions);
    },
  };
};

type Visit = { viewerKeyHash: string; dueAt: number };

/**
 * The alerts sent for visits on one link, each decided by the real policy
 * once its visit went quiet: the viewer limit sees the latest alert sent for
 * the same viewer key.
 */
const alertsSent = async (visitsDue: Visit[]): Promise<number> => {
  const { decideViewAlert } = await policy();
  const lastAlertByViewer = new Map<string, number>();
  let sent = 0;
  for (const visit of [...visitsDue].sort((a, b) => a.dueAt - b.dueAt)) {
    const last = lastAlertByViewer.get(visit.viewerKeyHash);
    const decision = decideViewAlert({
      now: new Date(visit.dueAt),
      startedAt: new Date(visit.dueAt - 10 * MINUTE),
      lastSeenAt: new Date(visit.dueAt - 2 * MINUTE),
      quietMs: 2 * MINUTE,
      emailNotify: true,
      lastAlertForViewerAt: last === undefined ? null : new Date(last),
      linkAlertsLastHour: sent,
      linkAlertsLastDay: sent,
    });
    if (decision === "send") {
      sent += 1;
      lastAlertByViewer.set(visit.viewerKeyHash, visit.dueAt);
    }
  }
  return sent;
};

test("a room page visit, then a new session starting on a file within the hour: one alert", async () => {
  const { hashViewerKey, resolveVisitViewerId } = await visits();
  const jar = browser();
  const t0 = Date.parse("2026-12-13T10:00:00Z");

  // The room page (room event, room session one).
  const roomViewer = resolveVisitViewerId(jar, {
    linkId: LINK,
    sessionId: "room-session-one",
  });
  // Twenty minutes later a new tab opens a file first: a new session, but the
  // same browser, so the same cookie.
  const fileViewer = resolveVisitViewerId(jar, {
    linkId: LINK,
    sessionId: "file-session-two",
  });

  assert.equal(fileViewer, roomViewer);
  assert.equal(
    await alertsSent([
      { viewerKeyHash: hashViewerKey(roomViewer), dueAt: t0 },
      { viewerKeyHash: hashViewerKey(fileViewer), dueAt: t0 + 20 * MINUTE },
    ]),
    1,
  );
});

test("the file and room events a room file sends first, with no cookie yet, agree", async () => {
  const { resolveVisitViewerId } = await visits();
  // Both requests leave the browser before either answer sets the cookie.
  const documentEvent = resolveVisitViewerId(browser(), {
    linkId: LINK,
    sessionId: "first-session",
  });
  const roomEvent = resolveVisitViewerId(browser(), {
    linkId: LINK,
    sessionId: "first-session",
  });
  assert.equal(documentEvent, roomEvent);
});

test("two files opened first in two new sessions: one alert", async () => {
  const { hashViewerKey, resolveVisitViewerId } = await visits();
  const jar = browser();
  const t0 = Date.parse("2026-12-13T10:00:00Z");

  // File one, in a new tab: its file and room events race with no cookie.
  const before = new Map(jar.store);
  const fileOneDocument = resolveVisitViewerId(jar, {
    linkId: LINK,
    sessionId: "tab-a",
  });
  const fileOneRoom = resolveVisitViewerId(browser(before), {
    linkId: LINK,
    sessionId: "tab-a",
  });
  // File two, later, in another new tab of the same browser.
  const fileTwo = resolveVisitViewerId(jar, {
    linkId: LINK,
    sessionId: "tab-b",
  });

  assert.equal(fileOneRoom, fileOneDocument);
  assert.equal(fileTwo, fileOneDocument);
  assert.equal(
    await alertsSent([
      { viewerKeyHash: hashViewerKey(fileOneDocument), dueAt: t0 },
      { viewerKeyHash: hashViewerKey(fileTwo), dueAt: t0 + 30 * MINUTE },
    ]),
    1,
  );
});

test("the visit viewer is scoped to its link and kept in a signed, HTTP-only cookie", async () => {
  const { resolveVisitViewerId } = await visits();
  const jar = browser();
  const onLink = resolveVisitViewerId(jar, {
    linkId: LINK,
    sessionId: "session",
  });
  const onOtherLink = resolveVisitViewerId(jar, {
    linkId: OTHER_LINK,
    sessionId: "session",
  });
  assert.notEqual(onOtherLink, onLink);

  const name = `dk_visit_viewer_${LINK}`;
  assert.ok(jar.store.has(name));
  assert.ok(jar.store.has(`dk_visit_viewer_${OTHER_LINK}`));
  assert.ok(!jar.store.get(name)!.includes(onLink), "the value is signed");
  assert.deepEqual(jar.options.get(name), {
    httpOnly: true,
    secure: false,
    sameSite: "lax",
    maxAge: 365 * 24 * 60 * 60,
    path: "/",
  });

  // A forged value is not trusted: the id falls back to the session's.
  const forged = browser(new Map([[name, "forged.value"]]));
  assert.equal(
    resolveVisitViewerId(forged, { linkId: LINK, sessionId: "session" }),
    onLink,
  );
});

test("the events route keys a visit's viewer by email when collected, else by the link's visit viewer", () => {
  const source = readFileSync(
    path.join(process.cwd(), "src/app/api/public/events/handler.ts"),
    "utf8",
  );
  const handler = source.slice(
    source.indexOf("async function handleEvent("),
    source.indexOf("async function handleFeedback("),
  );
  // Analytics viewer ids and numbers stay as they were.
  assert.match(
    handler,
    /const viewerKey = normalizedEmail \|\| anonymousUserId;/,
  );
  assert.match(handler, /p_viewer_key: viewerKey,/);
  assert.match(handler, /p_anonymous_user_id: anonymousUserId,/);
  // The visit uses the email when the link collects it, otherwise the
  // link-scoped visit viewer.
  assert.match(
    handler,
    /const visitViewerKey =\s*normalizedEmail \|\|\s*\(await getOrCreateVisitViewerId\(\{\s*linkId: payload\.linkId,\s*sessionId,?\s*\}\)\);/,
  );
  assert.match(handler, /viewerKeyHash: hashViewerKey\(visitViewerKey\),/);
  assert.doesNotMatch(handler, /hashViewerKey\(viewerKey\)/);
});
