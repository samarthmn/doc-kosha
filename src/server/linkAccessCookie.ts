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

export const signLinkAccessCookie = (scope: LinkAccessScope): string =>
  signCookie({
    resourceType: scope.resourceType,
    resourceId: scope.resourceId,
    linkId: scope.linkId,
    passwordStamp: linkPasswordStamp(scope.passwordHash),
    exp: Date.now() + LINK_ACCESS_COOKIE_TTL_SECONDS * 1000,
  } satisfies AccessCookiePayload);

/**
 * True when the cookie value is a live access cookie for this resource and
 * link, issued under the link's current password.
 */
export const isLinkAccessCookieValid = (
  cookieValue: string | null | undefined,
  scope: LinkAccessScope,
): boolean => {
  if (!cookieValue) return false;
  const payload = verifyCookie<AccessCookiePayload>(cookieValue);
  if (!payload) return false;
  return (
    payload.resourceType === scope.resourceType &&
    payload.resourceId === scope.resourceId &&
    payload.linkId === scope.linkId &&
    // Cookies issued before the stamp existed carry none: they stay valid
    // only on links that still have no password.
    (payload.passwordStamp ?? null) === linkPasswordStamp(scope.passwordHash)
  );
};
