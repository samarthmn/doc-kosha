import { getDeploymentEnv } from "@/lib/deployment";

// DK-15's own tests send this header ("1") so a local Playwright run filters
// headless browsers exactly as a hosted build does.
const E2E_STRICT_BOT_FILTER_HEADER = "x-dockosha-e2e-strict-bot-filter";

const KNOWN_BOT_TOKENS = [
  "googlebot",
  "bingbot",
  "yandexbot",
  "duckduckbot",
  "baiduspider",
  "slurp",
  "semrushbot",
  "ahrefsbot",
  "mj12bot",
  "petalbot",
  "applebot",
  "facebookexternalhit",
  "twitterbot",
  "linkedinbot",
  "discordbot",
  "slackbot",
  "telegrambot",
  "pinterestbot",
  "whatsapp",
  "skypeuripreview",
  "embedly",
  "quora link preview",
  // Avoid a broad "preview" token to prevent false positives (e.g. Safari Technology Preview).
  "link preview",
  "url preview",
  "prerender",
];

const GENERIC_BOT_WORDS = ["bot", "crawler", "spider", "scraper"];

// Headless browsers name themselves "HeadlessChrome" (or "Headless") in the
// user agent and in the sec-ch-ua client hints.
const HEADLESS_MARKER = "headless";
const HEADLESS_SIGNAL_HEADERS = [
  "user-agent",
  "sec-ch-ua",
  "sec-ch-ua-full-version-list",
] as const;

const isHeadlessBrowser = (headers: Headers): boolean =>
  HEADLESS_SIGNAL_HEADERS.some((name) =>
    (headers.get(name) ?? "").toLowerCase().includes(HEADLESS_MARKER),
  );

/**
 * True for crawlers, link previews and headless browsers. `allowHeadless`
 * exempts only the headless marker (never a crawler token); the events route
 * passes `isLocalHeadlessAllowed(headers)` so only local test runs use it.
 */
export const isProbablyBot = (
  headers: Headers,
  options?: { allowHeadless?: boolean },
): boolean => {
  if (!options?.allowHeadless && isHeadlessBrowser(headers)) {
    return true;
  }

  const userAgent = (headers.get("user-agent") ?? "").trim().toLowerCase();
  if (!userAgent) {
    return false;
  }

  return (
    KNOWN_BOT_TOKENS.some((token) => userAgent.includes(token)) ||
    GENERIC_BOT_WORDS.some((word) => userAgent.includes(word))
  );
};

/**
 * Lets local Playwright runs record views from headless browsers. False on
 * every hosted build (whatever PLAYWRIGHT says), without PLAYWRIGHT=true, and
 * for requests that carry the strict bot-filter header.
 */
export const isLocalHeadlessAllowed = (headers: Headers): boolean =>
  getDeploymentEnv() === "local" &&
  process.env.PLAYWRIGHT === "true" &&
  headers.get(E2E_STRICT_BOT_FILTER_HEADER)?.trim() !== "1";
