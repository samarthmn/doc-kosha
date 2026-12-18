import assert from "node:assert/strict";
import test from "node:test";
import {
  insecureCookieFromSetCookie,
  isViewerApiCall,
  shouldKeepSecureCookiesOnHttp,
} from "../e2e/helpers/httpCookies";

// DK-56: WebKit drops `Secure` cookies on the plain-http e2e server, so the
// WebKit core-flow test copies each real Set-Cookie into the browser without
// `Secure`. The app's cookies are unchanged; this is the test's copy.

const NOW_MS = Date.UTC(2026, 11, 13, 12, 0, 0);
const REQUEST = "http://localhost:3000/api/public/links/otp";

test("an access cookie is copied with its attributes, minus Secure", () => {
  const result = insecureCookieFromSetCookie(
    "dk_ev_document_abc=signed%3Dvalue; Path=/; Expires=Sat, 13 Dec 2026 13:00:00 GMT; Max-Age=3600; Secure; HttpOnly; SameSite=lax",
    REQUEST,
    NOW_MS,
  );
  assert.deepEqual(result, {
    action: "set",
    cookie: {
      name: "dk_ev_document_abc",
      value: "signed%3Dvalue",
      domain: "localhost",
      path: "/",
      expires: NOW_MS / 1000 + 3600,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  });
});

test("Expires is used without Max-Age; no expiry is a session cookie", () => {
  const withExpires = insecureCookieFromSetCookie(
    "a=1; Path=/x; Expires=Sun, 14 Dec 2026 12:00:00 GMT; Secure",
    REQUEST,
    NOW_MS,
  );
  assert.equal(withExpires.action, "set");
  if (withExpires.action === "set") {
    assert.equal(withExpires.cookie.expires, NOW_MS / 1000 + 86_400);
    assert.equal(withExpires.cookie.path, "/x");
    assert.equal(withExpires.cookie.httpOnly, false);
    assert.equal(withExpires.cookie.sameSite, "Lax");
  }
  const session = insecureCookieFromSetCookie("b=2; Secure", REQUEST, NOW_MS);
  assert.equal(session.action, "set");
  if (session.action === "set") {
    assert.equal(session.cookie.expires, -1);
    assert.equal(session.cookie.path, "/");
  }
});

test("an expired or zero Max-Age cookie clears the browser's copy", () => {
  assert.deepEqual(
    insecureCookieFromSetCookie(
      "dk_ev_document_abc=; Path=/; Max-Age=0; Secure; HttpOnly",
      REQUEST,
      NOW_MS,
    ),
    {
      action: "clear",
      name: "dk_ev_document_abc",
      domain: "localhost",
      path: "/",
    },
  );
  assert.equal(
    insecureCookieFromSetCookie(
      "c=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      REQUEST,
      NOW_MS,
    ).action,
    "clear",
  );
});

test("only WebKit on a plain-http server gets the copy", () => {
  assert.equal(
    shouldKeepSecureCookiesOnHttp("webkit", "http://localhost:3000"),
    true,
  );
  assert.equal(
    shouldKeepSecureCookiesOnHttp("chromium", "http://localhost:3000"),
    false,
  );
  assert.equal(
    shouldKeepSecureCookiesOnHttp("webkit", "https://staging.example"),
    false,
  );
  assert.equal(shouldKeepSecureCookiesOnHttp("webkit", undefined), false);
});

test("routes that can redirect go straight to the server", () => {
  const origin = "http://localhost:3000";
  const call = (path: string) => isViewerApiCall(new URL(path, origin), origin);
  // Copied through the helper: the gate, the code step and resolve.
  assert.equal(call("/api/public/links/otp"), true);
  assert.equal(call("/api/public/links/resolve"), true);
  assert.equal(call("/api/public/links/nda"), true);
  // Left alone: route.fulfill() cannot pass on their 3xx answers.
  assert.equal(call("/api/public/links/file?linkId=a&documentId=b"), false);
  assert.equal(call("/api/public/links/download?linkId=a"), false);
  assert.equal(call("/api/public/links/clear-session"), false);
  assert.equal(call("/api/public/links/file/"), false);
  // Other origins and other APIs are never touched.
  assert.equal(
    isViewerApiCall(
      new URL("http://localhost:9000/api/public/links/otp"),
      origin,
    ),
    false,
  );
  assert.equal(call("/api/public/events"), false);
});
