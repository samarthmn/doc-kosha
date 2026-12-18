import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  decideViewAlert,
  getViewAlertQuietMs,
  type ViewAlertDecisionInput,
} from "@/modules/view-alerts/viewAlertPolicy";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NOW = new Date("2026-12-12T12:00:00.000Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

const readSource = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

// A visit that ended five minutes ago, on a link with alerts on and no alert
// sent yet. Each case changes one thing.
const finishedVisit: ViewAlertDecisionInput = {
  now: NOW,
  startedAt: ago(10 * MINUTE),
  lastSeenAt: ago(5 * MINUTE),
  quietMs: 2 * MINUTE,
  emailNotify: true,
  lastAlertForViewerAt: null,
  linkAlertsLastHour: 0,
  linkAlertsLastDay: 0,
};

test("a finished visit on a link with alerts on is sent", () => {
  assert.equal(decideViewAlert(finishedVisit), "send");
});

test("activity 60 s ago inside a 120 s quiet period defers the alert", () => {
  assert.equal(
    decideViewAlert({ ...finishedVisit, lastSeenAt: ago(60 * SECOND) }),
    "defer",
  );
});

test("121 s without activity sends the alert", () => {
  assert.equal(
    decideViewAlert({ ...finishedVisit, lastSeenAt: ago(121 * SECOND) }),
    "send",
  );
});

test("a visit started 4 h 1 min ago and still active is alerted anyway", () => {
  assert.equal(
    decideViewAlert({
      ...finishedVisit,
      startedAt: ago(4 * HOUR + MINUTE),
      lastSeenAt: ago(5 * SECOND),
    }),
    "send",
  );
  assert.equal(
    decideViewAlert({
      ...finishedVisit,
      startedAt: ago(4 * HOUR - MINUTE),
      lastSeenAt: ago(5 * SECOND),
    }),
    "defer",
  );
});

test("the toggle off gives toggle_off, without waiting for the visit to end", () => {
  assert.deepEqual(decideViewAlert({ ...finishedVisit, emailNotify: false }), {
    skip: "toggle_off",
  });
  assert.deepEqual(
    decideViewAlert({
      ...finishedVisit,
      emailNotify: false,
      lastSeenAt: ago(5 * SECOND),
    }),
    { skip: "toggle_off" },
  );
});

test("an alert for this viewer and link 59 minutes ago gives viewer_limit, 61 minutes gives send", () => {
  assert.deepEqual(
    decideViewAlert({
      ...finishedVisit,
      lastAlertForViewerAt: ago(59 * MINUTE),
    }),
    { skip: "viewer_limit" },
  );
  assert.equal(
    decideViewAlert({
      ...finishedVisit,
      lastAlertForViewerAt: ago(61 * MINUTE),
    }),
    "send",
  );
});

test("50 alerts for the link in the last hour gives link_hour_limit", () => {
  assert.deepEqual(
    decideViewAlert({
      ...finishedVisit,
      linkAlertsLastHour: 50,
      linkAlertsLastDay: 50,
    }),
    { skip: "link_hour_limit" },
  );
  assert.equal(
    decideViewAlert({
      ...finishedVisit,
      linkAlertsLastHour: 49,
      linkAlertsLastDay: 49,
    }),
    "send",
  );
});

test("200 alerts for the link today gives link_day_limit", () => {
  assert.deepEqual(
    decideViewAlert({ ...finishedVisit, linkAlertsLastDay: 200 }),
    { skip: "link_day_limit" },
  );
  assert.equal(
    decideViewAlert({ ...finishedVisit, linkAlertsLastDay: 199 }),
    "send",
  );
});

test("limits apply when the alert would go out, not while the visit is still active", () => {
  // A viewer back 30 minutes after their last alert is deferred, not dropped:
  // by the time this visit ends the hour may have passed.
  assert.equal(
    decideViewAlert({
      ...finishedVisit,
      lastSeenAt: ago(10 * SECOND),
      lastAlertForViewerAt: ago(30 * MINUTE),
    }),
    "defer",
  );
});

const ENV_KEYS = [
  "NEXT_PUBLIC_APP_ENV",
  "NODE_ENV",
  "VIEW_ALERT_QUIET_MS",
] as const;
// Next types NODE_ENV as read-only; tests still need to set it.
const env = process.env as Record<string, string | undefined>;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
});

test("the quiet period is two minutes by default", () => {
  env.NEXT_PUBLIC_APP_ENV = "local";
  assert.equal(getViewAlertQuietMs(), 120_000);
});

test("VIEW_ALERT_QUIET_MS shortens the quiet period on a local deployment", () => {
  env.NEXT_PUBLIC_APP_ENV = "local";
  env.VIEW_ALERT_QUIET_MS = "3000";
  assert.equal(getViewAlertQuietMs(), 3_000);

  env.VIEW_ALERT_QUIET_MS = "0";
  assert.equal(getViewAlertQuietMs(), 0);
});

test("VIEW_ALERT_QUIET_MS is ignored unless the deployment is local", () => {
  env.VIEW_ALERT_QUIET_MS = "3000";

  env.NEXT_PUBLIC_APP_ENV = "staging";
  assert.equal(getViewAlertQuietMs(), 120_000);

  env.NEXT_PUBLIC_APP_ENV = "production";
  assert.equal(getViewAlertQuietMs(), 120_000);

  // A production build without NEXT_PUBLIC_APP_ENV counts as production.
  delete env.NEXT_PUBLIC_APP_ENV;
  env.NODE_ENV = "production";
  assert.equal(getViewAlertQuietMs(), 120_000);
});

test("a local value that is not whole milliseconds, or longer than two minutes, is ignored", () => {
  env.NEXT_PUBLIC_APP_ENV = "local";
  for (const value of ["", "abc", "-1", "1.5", "3e3", "600000"]) {
    env.VIEW_ALERT_QUIET_MS = value;
    assert.equal(getViewAlertQuietMs(), 120_000, `value ${value}`);
  }
});

test("the events route records visits only inside handleEvent, after the bot filter, from the viewer key hash", () => {
  const routeSource = readSource("src/app/api/public/events/handler.ts");
  const handler = routeSource.slice(
    routeSource.indexOf("async function handleEvent("),
    routeSource.indexOf("async function handleFeedback("),
  );

  assert.match(handler, /recordVisitActivity\(/);
  assert.equal(
    routeSource.split("recordVisitActivity(").length - 1,
    1,
    "visits are recorded in one place only",
  );
  // Review round 1 (G1, F3): the visit's viewer key is scoped to the link.
  assert.match(handler, /viewerKeyHash: hashViewerKey\(visitViewerKey\)/);

  // The bot filter answers before handleEvent runs (Phase 13's contract), so
  // a bot or a headless browser without the local allowance never reaches
  // the visit.
  const postHandler = routeSource.slice(
    routeSource.indexOf("export const handleEvents"),
  );
  assert.ok(
    postHandler.indexOf('skippedReason: "bot"') <
      postHandler.indexOf("handleEvent("),
  );
});

test("the browser no longer asks for alerts: no view token, no client call, no route", () => {
  // Spelled in parts so that a search of the repository for the retired
  // route and token finds no caller.
  const retiredRoute = ["notify", "view"].join("-");
  const retiredToken = ["notification", "View", "Token"].join("");

  assert.equal(
    existsSync(
      path.join(process.cwd(), "src/app/api/public/links", retiredRoute),
    ),
    false,
  );
  assert.equal(
    existsSync(path.join(process.cwd(), "src/server/viewNotification.ts")),
    false,
  );
  for (const file of [
    "src/app/api/public/events/handler.ts",
    "src/hooks/usePublicSubmissions.ts",
    "src/components/pages/PublicDocumentViewerClient.tsx",
  ]) {
    const source = readSource(file);
    assert.ok(!source.includes(retiredRoute), `${file} calls the old route`);
    assert.ok(!source.includes(retiredToken), `${file} uses the view token`);
  }
});

// Review round 2 (R26): 30 s, so a browser visit stays open while the viewer
// reads; the viewer reports reading time every 10 s
// (DWELL_REPORT_INTERVAL_MS), and nothing is sent in between.
test("Playwright's app server shortens the quiet period to 30 s", () => {
  assert.match(
    readSource("playwright.config.ts"),
    /VIEW_ALERT_QUIET_MS: "30000"/,
  );
});
