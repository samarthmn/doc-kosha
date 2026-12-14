import type { BrowserContext, Route } from "@playwright/test";

/**
 * WebKit on the plain-http e2e server (DK-56).
 *
 * The test server runs `next start`, so `NODE_ENV` is "production" and the
 * app marks its viewer cookies `Secure`, as it does in production (https).
 * Chromium keeps `Secure` cookies on http://localhost; WebKit drops them, so a
 * viewer who passes the email gate is sent straight back to it.
 *
 * The app is not changed. Instead, for WebKit on an http server only, the
 * viewer's `/api/public/links/*` calls (except the ones that can redirect)
 * go to the real server through `route.fetch()`, and every cookie the server
 * sets is copied into the browser without `Secure` before the page gets the
 * response. The gate, the code and every check still run against the real
 * server.
 */

type InsecureCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: false;
  sameSite: "Lax" | "Strict" | "None";
};

type CookieInstruction =
  | { action: "set"; cookie: InsecureCookie }
  | { action: "clear"; name: string; domain: string; path: string };

const SAME_SITE: Record<string, InsecureCookie["sameSite"]> = {
  lax: "Lax",
  strict: "Strict",
  none: "None",
};

/** One Set-Cookie line as a cookie for `context.addCookies`, minus Secure. */
export const insecureCookieFromSetCookie = (
  line: string,
  requestUrl: string,
  nowMs: number,
): CookieInstruction => {
  const [pair = "", ...attributes] = line.split(";");
  const separator = pair.indexOf("=");
  const name = pair.slice(0, separator).trim();
  const value = pair.slice(separator + 1).trim();
  let domain = new URL(requestUrl).hostname;
  let path = "/";
  let maxAge: number | null = null;
  let expiresAt: number | null = null;
  let httpOnly = false;
  let sameSite: InsecureCookie["sameSite"] = "Lax";

  for (const attribute of attributes) {
    const [rawKey = "", ...rest] = attribute.split("=");
    const key = rawKey.trim().toLowerCase();
    const attributeValue = rest.join("=").trim();
    if (key === "path" && attributeValue) path = attributeValue;
    else if (key === "domain" && attributeValue) domain = attributeValue;
    else if (key === "max-age") maxAge = Number(attributeValue);
    else if (key === "expires") expiresAt = Date.parse(attributeValue);
    else if (key === "httponly") httpOnly = true;
    else if (key === "samesite") {
      sameSite = SAME_SITE[attributeValue.toLowerCase()] ?? "Lax";
    }
  }

  // Max-Age wins over Expires; none of either is a session cookie.
  const expiresMs =
    maxAge !== null && Number.isFinite(maxAge)
      ? nowMs + maxAge * 1000
      : expiresAt !== null && Number.isFinite(expiresAt)
        ? expiresAt
        : null;
  if (expiresMs !== null && expiresMs <= nowMs) {
    return { action: "clear", name, domain, path };
  }

  return {
    action: "set",
    cookie: {
      name,
      value,
      domain,
      path,
      expires: expiresMs === null ? -1 : expiresMs / 1000,
      httpOnly,
      secure: false,
      // SameSite=None needs Secure; on http it falls back to the default.
      sameSite: sameSite === "None" ? "Lax" : sameSite,
    },
  };
};

/** Only WebKit drops `Secure` cookies on http, and only http needs this. */
export const shouldKeepSecureCookiesOnHttp = (
  browserName: string,
  baseURL: string | undefined,
): boolean => {
  if (browserName !== "webkit" || !baseURL) return false;
  return new URL(baseURL).protocol === "http:";
};

/**
 * The public link routes that can answer with a redirect. `route.fulfill()`
 * cannot pass a redirect on, so these go straight to the server, untouched.
 * `file` sends the viewer to the signed storage URL (307) and `download` to
 * the signed download URL (303); the browser follows the redirect itself, so
 * the file bytes and any range requests never pass through the test.
 * Their cookies only refresh the access and email cookies that the code step
 * already stored (each valid for an hour). WebKit drops the `Secure` refresh
 * on http and keeps the stored copy, so the viewer stays signed in.
 */
const REDIRECTING_ROUTES = new Set([
  "/api/public/links/clear-session",
  "/api/public/links/download",
  "/api/public/links/file",
]);

export const isViewerApiCall = (url: URL, origin: string): boolean =>
  url.origin === origin &&
  url.pathname.startsWith("/api/public/links/") &&
  !REDIRECTING_ROUTES.has(url.pathname.replace(/\/+$/, ""));

/**
 * On WebKit over http, copies the cookies the viewer's link calls set into
 * the browser without `Secure`. Elsewhere it does nothing.
 */
export const keepSecureCookiesOnHttp = async (
  context: BrowserContext,
  options: { browserName: string; baseURL: string | undefined },
): Promise<void> => {
  if (!shouldKeepSecureCookiesOnHttp(options.browserName, options.baseURL)) {
    return;
  }
  const origin = new URL(options.baseURL as string).origin;
  await context.route(
    (url) => isViewerApiCall(url, origin),
    async (route: Route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      const headers: Record<string, string> = {};
      for (const { name, value } of response.headersArray()) {
        if (name.toLowerCase() === "set-cookie") {
          const instruction = insecureCookieFromSetCookie(
            value,
            route.request().url(),
            Date.now(),
          );
          if (instruction.action === "set") {
            await context.addCookies([instruction.cookie]);
          } else {
            await context.clearCookies({
              name: instruction.name,
              domain: instruction.domain,
              path: instruction.path,
            });
          }
        } else {
          headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
        }
      }
      // The cookies are in the browser before the page sees the response.
      await route.fulfill({ response, headers });
    },
  );
};
