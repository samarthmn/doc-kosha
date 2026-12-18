import assert from "node:assert/strict";
import test from "node:test";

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

const scope = {
  resourceType: "document" as const,
  resourceId: "11111111-1111-4111-8111-111111111111",
  linkId: "22222222-2222-4222-8222-222222222222",
};
// Two bcrypt-shaped hashes of different passwords (bcrypt salts every hash).
const FIRST_HASH =
  "$2a$10$abcdefghijklmnopqrstuuYJ4mVq2b3wQx1lH6e5r8t9y0z1a2b3c";
const SECOND_HASH =
  "$2a$10$zyxwvutsrqponmlkjihgfeYJ4mVq2b3wQx1lH6e5r8t9y0z1a2b3c";

test("an access cookie stops working when the link's password changes", async () => {
  const { isLinkAccessCookieValid, signLinkAccessCookie } =
    await import("@/server/linkAccessCookie");

  const open = signLinkAccessCookie({ ...scope, passwordHash: null });
  assert.equal(
    isLinkAccessCookieValid(open, { ...scope, passwordHash: null }),
    true,
  );
  // The owner turns on a password: the cookie from before no longer opens it.
  assert.equal(
    isLinkAccessCookieValid(open, { ...scope, passwordHash: FIRST_HASH }),
    false,
  );

  const unlocked = signLinkAccessCookie({ ...scope, passwordHash: FIRST_HASH });
  assert.equal(
    isLinkAccessCookieValid(unlocked, { ...scope, passwordHash: FIRST_HASH }),
    true,
  );
  // A new password, or none, asks again.
  assert.equal(
    isLinkAccessCookieValid(unlocked, { ...scope, passwordHash: SECOND_HASH }),
    false,
  );
  assert.equal(
    isLinkAccessCookieValid(unlocked, { ...scope, passwordHash: null }),
    false,
  );
});

test("an access cookie is bound to its resource and link and never shows the hash", async () => {
  const { isLinkAccessCookieValid, signLinkAccessCookie } =
    await import("@/server/linkAccessCookie");

  const cookie = signLinkAccessCookie({ ...scope, passwordHash: FIRST_HASH });
  const linkScope = { ...scope, passwordHash: FIRST_HASH };
  assert.equal(
    isLinkAccessCookieValid(cookie, { ...linkScope, linkId: scope.resourceId }),
    false,
  );
  assert.equal(
    isLinkAccessCookieValid(cookie, {
      ...linkScope,
      resourceType: "data_room",
    }),
    false,
  );
  assert.equal(isLinkAccessCookieValid(undefined, linkScope), false);
  assert.equal(isLinkAccessCookieValid(`${cookie}x`, linkScope), false);

  const payload = Buffer.from(cookie.split(".")[0], "base64url").toString();
  assert.equal(payload.includes(FIRST_HASH), false);
});

test("cookies issued before the change keep working only on links without a password", async () => {
  const { signCookie } = await import("@/server/cookieHelper");
  const { isLinkAccessCookieValid } = await import("@/server/linkAccessCookie");

  const legacy = signCookie({ ...scope, exp: Date.now() + 60_000 });
  assert.equal(
    isLinkAccessCookieValid(legacy, { ...scope, passwordHash: null }),
    true,
  );
  assert.equal(
    isLinkAccessCookieValid(legacy, { ...scope, passwordHash: FIRST_HASH }),
    false,
  );
});

test("an expired access cookie is refused", async () => {
  const { signCookie } = await import("@/server/cookieHelper");
  const { isLinkAccessCookieValid } = await import("@/server/linkAccessCookie");

  const expired = signCookie({
    ...scope,
    passwordStamp: null,
    exp: Date.now() - 1,
  });
  assert.equal(
    isLinkAccessCookieValid(expired, { ...scope, passwordHash: null }),
    false,
  );
});
