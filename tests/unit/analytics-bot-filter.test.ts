import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  isLocalHeadlessAllowed,
  isProbablyBot,
} from "@/server/analyticsBotFilter";

const STRICT_BOT_FILTER_HEADER = "x-dockosha-e2e-strict-bot-filter";

const USER_AGENTS = {
  headlessChrome:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.6099.28 Safari/537.36",
  desktopChrome:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  desktopSafari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  desktopFirefox:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  iphoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  androidChrome:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  googlebot:
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
} as const;

const CHROME_CLIENT_HINTS =
  '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"';
const HEADLESS_CLIENT_HINTS =
  '"Chromium";v="120", "HeadlessChrome";v="120", "Not?A_Brand";v="99"';

const headlessRequest = (extra: Record<string, string> = {}): Headers =>
  new Headers({ "user-agent": USER_AGENTS.headlessChrome, ...extra });

const ENV_KEYS = ["NEXT_PUBLIC_APP_ENV", "PLAYWRIGHT", "NODE_ENV"] as const;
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

test("a HeadlessChrome/120 user agent is a bot", () => {
  assert.equal(isProbablyBot(headlessRequest()), true);
});

test("sec-ch-ua naming HeadlessChrome is a bot, even behind a desktop user agent", () => {
  const headers = new Headers({
    "user-agent": USER_AGENTS.desktopChrome,
    "sec-ch-ua": HEADLESS_CLIENT_HINTS,
  });

  assert.equal(isProbablyBot(headers), true);
});

test("a plain Headless marker in the user agent or sec-ch-ua is a bot", () => {
  assert.equal(
    isProbablyBot(
      new Headers({ "user-agent": `${USER_AGENTS.desktopChrome} Headless` }),
    ),
    true,
  );
  assert.equal(
    isProbablyBot(
      new Headers({
        "user-agent": USER_AGENTS.desktopChrome,
        "sec-ch-ua": '"Headless";v="1", "Chromium";v="131"',
      }),
    ),
    true,
  );
});

test("real viewers are not bots: desktop Chrome, Safari and Firefox, iPhone Safari and Android Chrome", () => {
  const realViewers: Array<[string, Headers]> = [
    [
      "desktop Chrome",
      new Headers({
        "user-agent": USER_AGENTS.desktopChrome,
        "sec-ch-ua": CHROME_CLIENT_HINTS,
      }),
    ],
    [
      "desktop Safari",
      new Headers({ "user-agent": USER_AGENTS.desktopSafari }),
    ],
    [
      "desktop Firefox",
      new Headers({ "user-agent": USER_AGENTS.desktopFirefox }),
    ],
    ["iPhone Safari", new Headers({ "user-agent": USER_AGENTS.iphoneSafari })],
    [
      "Android Chrome",
      new Headers({
        "user-agent": USER_AGENTS.androidChrome,
        "sec-ch-ua": CHROME_CLIENT_HINTS,
        "sec-ch-ua-mobile": "?1",
      }),
    ],
  ];

  for (const [name, headers] of realViewers) {
    assert.equal(isProbablyBot(headers), false, name);
  }
});

test("allowHeadless lets a headless browser through", () => {
  assert.equal(
    isProbablyBot(headlessRequest(), { allowHeadless: true }),
    false,
  );
  assert.equal(
    isProbablyBot(
      new Headers({
        "user-agent": USER_AGENTS.desktopChrome,
        "sec-ch-ua": HEADLESS_CLIENT_HINTS,
      }),
      { allowHeadless: true },
    ),
    false,
  );
});

test("allowHeadless never lets a crawler or link preview through", () => {
  const crawlers = [
    USER_AGENTS.googlebot,
    `${USER_AGENTS.headlessChrome} (compatible; Googlebot/2.1)`,
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "WhatsApp/2.23.20.0",
    "ExampleCrawler/1.0",
  ];

  for (const userAgent of crawlers) {
    const headers = new Headers({ "user-agent": userAgent });
    assert.equal(isProbablyBot(headers), true, userAgent);
    assert.equal(
      isProbablyBot(headers, { allowHeadless: true }),
      true,
      userAgent,
    );
  }
});

test("local with PLAYWRIGHT=true allows headless test browsers", () => {
  env.NEXT_PUBLIC_APP_ENV = "local";
  env.PLAYWRIGHT = "true";

  assert.equal(isLocalHeadlessAllowed(headlessRequest()), true);
  assert.equal(
    isProbablyBot(headlessRequest(), {
      allowHeadless: isLocalHeadlessAllowed(headlessRequest()),
    }),
    false,
  );
});

test("the strict bot-filter header turns the local allowance off", () => {
  env.NEXT_PUBLIC_APP_ENV = "local";
  env.PLAYWRIGHT = "true";
  const strict = headlessRequest({ [STRICT_BOT_FILTER_HEADER]: "1" });

  assert.equal(isLocalHeadlessAllowed(strict), false);
  assert.equal(
    isProbablyBot(strict, { allowHeadless: isLocalHeadlessAllowed(strict) }),
    true,
  );
});

test("PLAYWRIGHT=true on a production or staging build never allows headless browsers", () => {
  env.PLAYWRIGHT = "true";
  for (const appEnv of ["production", "staging"]) {
    env.NEXT_PUBLIC_APP_ENV = appEnv;
    const headers = headlessRequest();

    assert.equal(isLocalHeadlessAllowed(headers), false, appEnv);
    assert.equal(
      isProbablyBot(headers, {
        allowHeadless: isLocalHeadlessAllowed(headers),
      }),
      true,
      appEnv,
    );
  }
});

test("a production build without NEXT_PUBLIC_APP_ENV counts as production, not local", () => {
  env.NODE_ENV = "production";
  env.PLAYWRIGHT = "true";

  assert.equal(isLocalHeadlessAllowed(headlessRequest()), false);
});

test("local without PLAYWRIGHT=true does not allow headless browsers", () => {
  env.NEXT_PUBLIC_APP_ENV = "local";

  assert.equal(isLocalHeadlessAllowed(headlessRequest()), false);

  env.PLAYWRIGHT = "1";
  assert.equal(isLocalHeadlessAllowed(headlessRequest()), false);
});

test("the events route filters bots before recording, with headless browsers allowed only by the local test allowance", () => {
  const routeSource = readFileSync(
    path.join(process.cwd(), "src/app/api/public/events/handler.ts"),
    "utf8",
  );
  const postHandler = routeSource.slice(
    routeSource.indexOf("export const handleEvents"),
  );
  const allowance = postHandler.indexOf("isLocalHeadlessAllowed(req.headers)");
  const botCheck = postHandler.indexOf("isProbablyBot(req.headers");
  const skipped = postHandler.indexOf('skippedReason: "bot"');
  const recording = postHandler.indexOf("handleEvent(");

  assert.ok(allowance >= 0, "the route reads the local test allowance");
  assert.ok(botCheck >= 0, "the route runs the bot filter");
  assert.ok(skipped > botCheck, "bot events are answered as skipped");
  assert.ok(recording > skipped, "bot events return before any recording");
  assert.ok(allowance < recording && botCheck < recording);
  assert.doesNotMatch(routeSource, /headlesschrome/i);
});
