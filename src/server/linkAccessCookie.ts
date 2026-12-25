import { createHmac } from "crypto";
import { serverEnv } from "@/lib/env";
import { signCookie, verifyCookie } from "@/server/cookieHelper";
import type {
  AccessCookiePayload,
  PublicResourceType,
} from "@/server/cookieConstants";

/** How long a viewer's access cookie lasts before resolve must renew it. */
export const LINK_ACCESS_COOKIE_TTL_SECONDS = 60 * 60;

/**
 * What a link's access cookie is valid for: one resource, opened through one
 * link, under the password the link had when the cookie was issued.
 */
export type LinkAccessScope = {
  resourceType: PublicResourceType;
  resourceId: string;
  linkId: string;
  /** The link's current `password_hash`; null when it has no password. */
  passwordHash: string | null | undefined;
};

/**
 * A keyed digest of the link's password hash, or null for a link without a
 * password. It changes whenever the owner sets, changes or removes the
 * password (bcrypt salts every hash), so a cookie issued before that no
 * longer matches the link and the viewer is asked for the password again.
 */
export const linkPasswordStamp = (
  passwordHash: string | null | undefined,
): string | null =>
  passwordHash
    ? createHmac("sha256", serverEnv.COOKIE_SECRET)
        .update(`link-password:${passwordHash}`)
        .digest("base64url")
    : null;

/** Marks a signed value as a link access cookie. */
export const LINK_ACCESS_COOKIE_KIND = "link_access" as const;

/**
 * The fields an access cookie may carry. Access cookies issued before
 * `kind` existed carry the same fields without it.
 */
const ACCESS_COOKIE_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "resourceType",
  "resourceId",
  "linkId",
  "passwordStamp",
  "exp",
]);

/** Signs an access cookie value. Every access cookie is signed here. */
export const signAccessCookiePayload = (fields: {
  resourceType: PublicResourceType;
  resourceId: string;
  linkId: string;
  passwordStamp: string | null;
  exp: number;
}): string =>
  signCookie({
    kind: LINK_ACCESS_COOKIE_KIND,
    resourceType: fields.resourceType,
    resourceId: fields.resourceId,
    linkId: fields.linkId,
    passwordStamp: fields.passwordStamp,
    exp: fields.exp,
  } satisfies AccessCookiePayload);

export const signLinkAccessCookie = (scope: LinkAccessScope): string =>
  signAccessCookiePayload({
    resourceType: scope.resourceType,
    resourceId: scope.resourceId,
    linkId: scope.linkId,
    passwordStamp: linkPasswordStamp(scope.passwordHash),
    exp: Date.now() + LINK_ACCESS_COOKIE_TTL_SECONDS * 1000,
  });

/**
 * True when a verified payload has the access cookie's own shape. Other
 * cookies are signed with the same key, so a valid signature alone does not
 * make a value an access cookie: a value with another `kind`, or with any
 * field an access cookie never carries, is refused. Access cookies issued
 * before `kind` existed have no `kind` and only access cookie fields, so
 * they stay valid.
 */
const hasAccessCookieShape = (payload: Record<string, unknown>): boolean =>
  (payload.kind === undefined || payload.kind === LINK_ACCESS_COOKIE_KIND) &&
  Object.keys(payload).every((field) => ACCESS_COOKIE_FIELDS.has(field));

/**
 * True when the cookie value is a live access cookie for this resource and
 * link, issued under the link's current password. Both access paths judge
 * access cookies here, under every switch value.
 */
export const isLinkAccessCookieValid = (
  cookieValue: string | null | undefined,
  scope: LinkAccessScope,
): boolean => {
  if (!cookieValue) return false;
  const payload = verifyCookie<AccessCookiePayload>(cookieValue);
  if (!payload || !hasAccessCookieShape(payload)) return false;
  return (
    payload.resourceType === scope.resourceType &&
    payload.resourceId === scope.resourceId &&
    payload.linkId === scope.linkId &&
    // Cookies issued before the stamp existed carry none: they stay valid
    // only on links that still have no password.
    (payload.passwordStamp ?? null) === linkPasswordStamp(scope.passwordHash)
  );
};
