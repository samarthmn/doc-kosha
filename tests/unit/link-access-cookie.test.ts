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

// Fix round 7 (DK-70): the access cookie check accepts only access cookies.
// Other cookies are signed with the same key, so a valid signature alone
// must not make a value an access cookie, under any switch value.

test("an access cookie in the shape the released code issues keeps working, with the same password rule", async () => {
  const { signCookie } = await import("@/server/cookieHelper");
  const { isLinkAccessCookieValid, linkPasswordStamp } =
    await import("@/server/linkAccessCookie");

  // origin/staging and origin/main sign exactly these fields, with no kind.
  const released = (passwordHash: string | null) =>
    signCookie({
      resourceType: scope.resourceType,
      resourceId: scope.resourceId,
      linkId: scope.linkId,
      passwordStamp: linkPasswordStamp(passwordHash),
      exp: Date.now() + 60_000,
    });
  assert.equal(
    isLinkAccessCookieValid(released(null), { ...scope, passwordHash: null }),
    true,
  );
  assert.equal(
    isLinkAccessCookieValid(released(FIRST_HASH), {
      ...scope,
      passwordHash: FIRST_HASH,
    }),
    true,
  );
  assert.equal(
    isLinkAccessCookieValid(released(FIRST_HASH), {
      ...scope,
      passwordHash: SECOND_HASH,
    }),
    false,
  );
  assert.equal(
    isLinkAccessCookieValid(released(null), {
      ...scope,
      passwordHash: FIRST_HASH,
    }),
    false,
  );
});

test("a new access cookie says it is one", async () => {
  const { signLinkAccessCookie } = await import("@/server/linkAccessCookie");
  const cookie = signLinkAccessCookie({ ...scope, passwordHash: null });
  const payload = JSON.parse(
    Buffer.from(cookie.split(".")[0], "base64url").toString(),
  ) as Record<string, unknown>;
  assert.equal(payload.kind, "link_access");
  assert.deepEqual(Object.keys(payload).sort(), [
    "exp",
    "kind",
    "linkId",
    "passwordStamp",
    "resourceId",
    "resourceType",
  ]);
});

test("a value with another kind, or a field an access cookie never carries, is refused", async () => {
  const { signCookie } = await import("@/server/cookieHelper");
  const { isLinkAccessCookieValid } = await import("@/server/linkAccessCookie");
  const linkScope = { ...scope, passwordHash: null };
  const base = { ...scope, passwordStamp: null, exp: Date.now() + 60_000 };

  assert.equal(
    isLinkAccessCookieValid(
      signCookie({ ...base, kind: "link_access" }),
      linkScope,
    ),
    true,
  );
  for (const kind of ["link_access_x", "single-upload-intent", "", null, 1]) {
    assert.equal(
      isLinkAccessCookieValid(signCookie({ ...base, kind }), linkScope),
      false,
      `kind ${JSON.stringify(kind)}`,
    );
  }
  for (const extra of [
    { email: "viewer@example.com" },
    { contentPath: "a/b.pdf" },
    { anything: true },
  ]) {
    assert.equal(
      isLinkAccessCookieValid(signCookie({ ...base, ...extra }), linkScope),
      false,
      `extra ${Object.keys(extra)[0]}`,
    );
    assert.equal(
      isLinkAccessCookieValid(
        signCookie({ ...base, kind: "link_access", ...extra }),
        linkScope,
      ),
      false,
      `kind and extra ${Object.keys(extra)[0]}`,
    );
  }
});

test("the other cookies signed with the same key are refused as access cookies, even with this link's ids", async () => {
  const { signCookie, signVerifiedEmailCookie } =
    await import("@/server/cookieHelper");
  const { isLinkAccessCookieValid } = await import("@/server/linkAccessCookie");
  const linkScope = { ...scope, passwordHash: null };
  const exp = Date.now() + 60_000;

  const others: Record<string, string> = {
    // The real signer of the verified-email cookie.
    "verified email": signVerifiedEmailCookie({
      ...scope,
      email: "viewer@example.com",
      exp,
    }),
    // The shapes of the other signers, with this link's ids added: the worst
    // case for a value that is not an access cookie.
    version: signCookie({ ...scope, contentPath: "w/d/v1.pdf", exp }),
    "visit viewer": signCookie({ ...scope, visitViewerId: "v-1", exp }),
    "anonymous viewer": signCookie({ ...scope, anonymousUserId: "a-1", exp }),
    "single upload intent": signCookie({
      ...scope,
      kind: "single-upload-intent",
      version: 1,
      exp,
    }),
    "multipart upload intent": signCookie({
      ...scope,
      kind: "multipart-upload-intent",
      version: 1,
      exp,
    }),
  };
  for (const [name, value] of Object.entries(others)) {
    assert.equal(isLinkAccessCookieValid(value, linkScope), false, name);
  }
});

test("an access cookie does not pass as a verified-email cookie", async () => {
  const { verifyVerifiedEmailCookie } = await import("@/server/cookieHelper");
  const { signLinkAccessCookie } = await import("@/server/linkAccessCookie");
  const access = signLinkAccessCookie({ ...scope, passwordHash: null });
  assert.equal(verifyVerifiedEmailCookie(access, scope), null);
});
