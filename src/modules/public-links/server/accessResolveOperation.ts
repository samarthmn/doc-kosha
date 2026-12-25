import type { NextRequest } from "next/server";
import bcrypt from "bcryptjs";
import {
  otpRefusesUnavailableLinks,
  usesPasswordBeforeNda,
} from "@/lib/featureSwitches";
import { requiresVerifiedViewerEmail } from "@/lib/publicLinkEmailPolicy";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import { isLinkAlcActive } from "@/server/linkAlc";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { resolveEffectivePublicLanguage } from "@/modules/public-links/server/settings";
import type { PublicLanguage } from "@/modules/public-links/types";
import type {
  HostContext,
  NdaGateReport,
  PublicLinkAccessDenied,
  PublicLinkRow,
  ResolveAccess,
  ResolveRoomAccess,
  ResolveRoomDocument,
  ServiceClient,
} from "./accessDecisionTypes";
import {
  denyJson,
  denyResponse,
  documentBelongsToLink,
  findNdaSignature,
  loadRoomStatus,
  runGates,
  withLanguage,
  type Gate,
} from "./accessGates";
import {
  buildNdaGateResponse,
  enforceBandwidthLimit,
  enforcePasswordRateLimit,
  ensureHostAccess,
  hasValidAccessCookie,
  readVerifiedEmail,
  releasePasswordCharge,
} from "./resolveGateHelpers";
import {
  grantsNothing,
  isDocumentAllowedForRoomLink,
  loadRoomLinkPermissions,
  ROOM_LIST_FAILED_MESSAGE,
  type RoomLinkPermissions,
} from "./roomLinkDocuments";

/**
 * The gate lists of `resolve`, one per kind of request, in today's order.
 * The NDA step still runs before the password step on a document link.
 */

type ResolveCtx = {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId: string | null;
  dataRoomId: string | null;
  password: string | undefined;
  link: PublicLinkRow | null;
  publicLanguage: PublicLanguage | undefined;
  host: HostContext;
  verifiedEmail: string | null;
  passwordMatches: boolean;
  restricted: boolean;
  permissions: RoomLinkPermissions;
  room: ResolveRoomAccess["room"] | null;
  document: ResolveRoomDocument | null;
  hasConsumedOpenOnceAccess: boolean;
  /** The email the room-document NDA step reads (the room scope's). */
  ndaEmail: string | null;
  normalizedScopedEmail: string | null;
};

/**
 * What the link steps below read and write. `resolve` and `nda.sign` share
 * the availability, host, password and list steps, so both answer alike.
 */
export type LinkStepCtx = {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  link: PublicLinkRow | null;
  publicLanguage: PublicLanguage | null | undefined;
  host: HostContext;
  password: string | undefined;
  passwordMatches: boolean;
  hasConsumedOpenOnceAccess: boolean;
  restricted: boolean;
};

const linkOf = (ctx: { link: PublicLinkRow | null }): PublicLinkRow => {
  if (!ctx.link) throw new Error("public-link access: link gate missing");
  return ctx.link;
};

const languageOf = (ctx: {
  publicLanguage: PublicLanguage | null | undefined;
}): PublicLanguage => ctx.publicLanguage as PublicLanguage;

const json = (
  ctx: { publicLanguage: PublicLanguage | null | undefined },
  body: Record<string, unknown>,
  status: number,
): PublicLinkAccessDenied =>
  denyJson(withLanguage(body, ctx.publicLanguage ?? undefined), status);

const ACCESS_EVALUATION_UNAVAILABLE = {
  error: "Access evaluation is temporarily unavailable",
  code: "ACCESS_EVALUATION_UNAVAILABLE",
} as const;

// --- Steps shared by the three kinds ----------------------------------------

const linkGate = (
  scope: "document" | "data_room" | "any",
): Gate<ResolveCtx> => ({
  name: "link",
  run: async (ctx) => {
    let query = ctx.supabase.from("links").select("*").eq("id", ctx.linkId);
    if (scope === "document") {
      query = query.eq("document_id", ctx.documentId as string);
    } else if (scope === "data_room") {
      query = query.eq("data_room_id", ctx.dataRoomId as string);
    }
    const { data, error } = await query.maybeSingle();
    if (error || !data) {
      return denyJson({ error: "Link not found", code: "NOT_FOUND" }, 404);
    }
    ctx.link = data;
    return null;
  },
});

const languageGate: Gate<ResolveCtx> = {
  name: "language",
  run: async (ctx) => {
    const link = linkOf(ctx);
    ctx.publicLanguage = await resolveEffectivePublicLanguage({
      workspaceId: link.workspace_id,
      linkPublicLanguageOverride: link.public_language_override,
    });
    return null;
  },
};

const entitlementGate: Gate<ResolveCtx> = {
  name: "entitlement",
  run: async (ctx) =>
    (await hasWorkspaceEntitlement(linkOf(ctx).workspace_id))
      ? null
      : json(ctx, { error: "Link not found", code: "NOT_FOUND" }, 404),
};

export const linkHostGate = <Ctx extends LinkStepCtx>(): Gate<Ctx> => ({
  name: "host",
  run: async (ctx) => {
    const hostCheck = await ensureHostAccess(
      ctx.req,
      ctx.supabase,
      linkOf(ctx).workspace_id,
      ctx.publicLanguage ?? undefined,
    );
    if (!hostCheck.ok) {
      return denyResponse(hostCheck.response, { code: null, error: null });
    }
    ctx.host = hostCheck.context;
    return null;
  },
});

const hostGate: Gate<ResolveCtx> = linkHostGate<ResolveCtx>();

/** The availability step: 410 `REVOKED` or 410 `EXPIRED`. */
export const revokedOrExpired = (
  ctx: LinkStepCtx,
  options: { allowConsumedOpenOnce: boolean },
): PublicLinkAccessDenied | null => {
  const link = linkOf(ctx);
  if (
    link.revoked_at &&
    !(options.allowConsumedOpenOnce && ctx.hasConsumedOpenOnceAccess)
  ) {
    return json(ctx, { error: "Link revoked", code: "REVOKED" }, 410);
  }
  if (link.expires_at && new Date(link.expires_at) < new Date()) {
    return json(ctx, { error: "Link expired", code: "EXPIRED" }, 410);
  }
  return null;
};

/**
 * Why an email code request (send or verify) is refused on this link, or
 * null. A revoked or expired link sends no code and checks none
 * (`OTP_LINK_AVAILABILITY=refuse`, the default). A browser that already
 * spent an open-once room link, shown by its room access cookie, still gets
 * a code, as the room-document step lets it back in. A spent open-once
 * document link gets none: nothing opens it again. Used by both access paths.
 */
export const otpLinkUnavailability = (params: {
  req: NextRequest;
  link: Pick<
    PublicLinkRow,
    "revoked_at" | "expires_at" | "open_once" | "password_hash"
  >;
  resourceType: "document" | "data_room";
  resourceId: string;
  linkId: string;
}): "REVOKED" | "EXPIRED" | null => {
  if (!otpRefusesUnavailableLinks()) return null;
  const { link } = params;
  if (
    link.revoked_at &&
    !(
      params.resourceType === "data_room" &&
      link.open_once &&
      hasValidAccessCookie(
        params.req,
        params.resourceType,
        params.resourceId,
        params.linkId,
        link.password_hash,
      )
    )
  ) {
    return "REVOKED";
  }
  if (link.expires_at && new Date(link.expires_at) < new Date()) {
    return "EXPIRED";
  }
  return null;
};

/**
 * True when a document link asks for its password before the NDA step: the
 * link has both, and `NDA_PASSWORD_ORDER=password_first` (the default). The
 * order is then email code, password, signature, on `resolve` and on
 * `nda/sign`, on both access paths. NDA-only and password-only links, and
 * room links, never change.
 */
export const documentPasswordBeforeNda = (
  link: Pick<PublicLinkRow, "nda_gate" | "password_hash">,
): boolean =>
  usesPasswordBeforeNda() && Boolean(link.nda_gate && link.password_hash);

/**
 * The password step. A valid access cookie of any of `cookieScopes` stands in
 * for the password; otherwise it is checked under the per-link rate limit.
 */
export const passwordGate = <Ctx extends LinkStepCtx>(
  cookieScopes: (ctx: Ctx) => Array<["document" | "data_room", string]>,
): Gate<Ctx> => ({
  name: "password",
  run: async (ctx) => {
    const link = linkOf(ctx);
    const hasCookie = cookieScopes(ctx).some(([type, id]) =>
      hasValidAccessCookie(ctx.req, type, id, ctx.linkId, link.password_hash),
    );
    ctx.passwordMatches = hasCookie;
    if (!link.password_hash || hasCookie) return null;
    const publicLanguage = languageOf(ctx);
    if (!ctx.password) {
      return json(
        ctx,
        { error: "Password required", code: "PASSWORD_REQUIRED" },
        401,
      );
    }
    const rateLimitResponse = await enforcePasswordRateLimit(
      ctx.supabase,
      ctx.linkId,
      publicLanguage,
    );
    if (rateLimitResponse) {
      return denyResponse(rateLimitResponse, {
        code: "BAD_PASSWORD",
        error: "Incorrect password",
      });
    }
    const badPassword = () =>
      json(ctx, { error: "Incorrect password", code: "BAD_PASSWORD" }, 401);
    let matches = false;
    try {
      matches = await bcrypt.compare(ctx.password, link.password_hash);
    } catch (err) {
      console.error("[public-link-access] Password compare failed", err);
      return badPassword();
    }
    if (!matches) return badPassword();
    await releasePasswordCharge(ctx.supabase, ctx.linkId);
    ctx.passwordMatches = true;
    return null;
  },
});

const bandwidthGate: Gate<ResolveCtx> = {
  name: "bandwidth",
  run: async (ctx) => {
    const response = await enforceBandwidthLimit(
      linkOf(ctx).workspace_id,
      ctx.publicLanguage,
    );
    return response
      ? denyResponse(response, {
          code: "BANDWIDTH_LIMIT_REACHED",
          error: "Bandwidth limit reached",
        })
      : null;
  },
};

/** A name worth showing, or null so the browser keeps its placeholder. */
const nonEmptyName = (value: string | null | undefined): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/**
 * The name the signed PDF will print as the covered document: the room's
 * name when the request names a room (a document opened inside a room link
 * signs the room's NDA), otherwise the document's title. It reads the same
 * rows the sign step reads, scoped to the link's workspace.
 */
const loadCoveredName = async (ctx: ResolveCtx): Promise<string | null> => {
  const link = linkOf(ctx);
  if (ctx.dataRoomId) {
    const status = await loadRoomStatus(
      ctx.supabase,
      ctx.dataRoomId,
      link.workspace_id,
    );
    return status.ok ? nonEmptyName(status.room.name) : null;
  }
  if (!ctx.documentId) return null;
  const { data, error } = await ctx.supabase
    .from("documents")
    .select("title, workspace_id, data_room_id")
    .eq("id", ctx.documentId)
    .maybeSingle();
  if (error) {
    console.error("[public-link-access] Covered name lookup failed", {
      linkId: ctx.linkId,
      error,
    });
    return null;
  }
  if (!data || !documentBelongsToLink(link, data)) return null;
  return nonEmptyName(data.title);
};

/**
 * The NDA step. When it answers, it also reports whether every other check
 * this link requires passes for this request (`otherChecksPass`). Only when
 * the email is verified and those checks pass does the answer name the
 * covered document or room (`covered_name`, task 18); otherwise the body is
 * today's.
 */
const ndaGate = (
  emailOf: (ctx: ResolveCtx) => string | null,
  otherChecksPass: (ctx: ResolveCtx) => Promise<boolean> | boolean,
): Gate<ResolveCtx> => ({
  name: "nda",
  run: async (ctx) => {
    const link = linkOf(ctx);
    if (!link.nda_gate) return null;
    const email = emailOf(ctx);
    const answer = async (
      message: string,
      code: NdaGateReport["code"],
    ): Promise<PublicLinkAccessDenied> => {
      const emailVerified = Boolean(email);
      const othersPass = emailVerified ? await otherChecksPass(ctx) : false;
      const coveredNameAllowed = emailVerified && othersPass;
      const coveredName = coveredNameAllowed
        ? await loadCoveredName(ctx)
        : null;
      const response = await buildNdaGateResponse(
        ctx.supabase,
        link,
        message,
        code,
        ctx.publicLanguage,
        email,
        coveredName,
      );
      return {
        ...denyResponse(response, { code, error: message }),
        nda: {
          code,
          emailVerified,
          otherChecksPass: othersPass,
          coveredNameAllowed,
        },
      };
    };
    if (!email) {
      return answer("Email verification required for NDA", "NDA_SIGN_REQUIRED");
    }
    const signature = await findNdaSignature(ctx.supabase, ctx.linkId, email);
    if (!signature) {
      return answer("NDA signature required", "NDA_SIGN_REQUIRED");
    }
    if (!signature.signed_pdf_path) {
      return answer("Signed NDA is being prepared", "NDA_PDF_PENDING");
    }
    return null;
  },
});

/** The room link's lists: the block list, and the allow list without room rules. */
export const blockedOrNotAllowed = (
  ctx: Pick<LinkStepCtx, "restricted" | "publicLanguage">,
  allowlist: Awaited<ReturnType<typeof fetchLinkAllowlistStatus>>,
): PublicLinkAccessDenied | null => {
  const notAllowed = () =>
    json(ctx, { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" }, 403);
  if (allowlist.isActive && allowlist.emailBlocked === true) {
    return notAllowed();
  }
  if (
    !ctx.restricted &&
    allowlist.isActive &&
    allowlist.emailAllowed === false
  ) {
    return notAllowed();
  }
  return null;
};

const emailRequired = (ctx: ResolveCtx): PublicLinkAccessDenied =>
  json(
    ctx,
    { error: "Email verification required", code: "EMAIL_OTP_REQUIRED" },
    401,
  );

const alcDenied = (ctx: ResolveCtx): PublicLinkAccessDenied =>
  json(ctx, { error: "Access denied", code: "ALC_NOT_ALLOWED" }, 403);

// --- Document link -----------------------------------------------------------
// Order: link, language, entitlement, host, verified email, allow list, NDA,
// password, bandwidth. A link with both an NDA and a password asks for the
// password before the NDA step (`documentPasswordBeforeNda`): verified email,
// allow list, password, NDA. Revocation and expiry are judged by the
// `resolve_public_link` call that follows.

const documentPasswordGate = passwordGate<ResolveCtx>((ctx) => [
  ["document", ctx.documentId as string],
]);

const documentGates: readonly Gate<ResolveCtx>[] = [
  linkGate("document"),
  languageGate,
  entitlementGate,
  hostGate,
  {
    name: "email_verification",
    run: async (ctx) => {
      const link = linkOf(ctx);
      const cookieVerifiedEmail = readVerifiedEmail(
        ctx.req,
        "document",
        ctx.documentId as string,
        ctx.linkId,
      );
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        cookieVerifiedEmail,
      );
      ctx.verifiedEmail =
        allowlist.normalizedEmail ?? cookieVerifiedEmail ?? null;
      const required = requiresVerifiedViewerEmail({
        emailVerification: link.email_verification,
        ndaGate: link.nda_gate,
        collectEmailForAnalytics: link.collect_email_for_analytics,
        dynamicWatermarkEmail:
          link.apply_watermark && link.dynamic_watermark_email,
        allowlistActive: allowlist.isActive,
      });
      if (required && !ctx.verifiedEmail) return emailRequired(ctx);
      if (allowlist.isActive && allowlist.emailAllowed === false) {
        return json(
          ctx,
          { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
          403,
        );
      }
      return null;
    },
  },
  {
    name: "password_before_nda",
    run: (ctx) =>
      documentPasswordBeforeNda(linkOf(ctx))
        ? documentPasswordGate.run(ctx)
        : null,
  },
  ndaGate(
    (ctx) => ctx.verifiedEmail,
    (ctx) => {
      const link = linkOf(ctx);
      // Unless the password was checked above (password before the NDA), the
      // password step is still ahead: only a valid access cookie (or no
      // password) counts. Revocation and expiry would refuse later.
      const passwordProven =
        !link.password_hash ||
        ctx.passwordMatches ||
        hasValidAccessCookie(
          ctx.req,
          "document",
          ctx.documentId as string,
          ctx.linkId,
          link.password_hash,
        );
      return (
        passwordProven &&
        revokedOrExpired(ctx, { allowConsumedOpenOnce: false }) === null
      );
    },
  ),
  {
    name: "password",
    // Already proven when the password came before the NDA step.
    run: (ctx) => (ctx.passwordMatches ? null : documentPasswordGate.run(ctx)),
  },
  bandwidthGate,
];

// --- Room link ---------------------------------------------------------------
// Order: link, language, entitlement, room id, revocation, expiry, host,
// password, verified email, block and allow lists, room rules, NDA,
// bandwidth, room status.

const roomStatusForRoom: Gate<ResolveCtx> = {
  name: "room_status",
  run: async (ctx) => {
    const link = linkOf(ctx);
    const { data: room } = await ctx.supabase
      .from("data_rooms")
      .select("id, name, description, workspace_id, created_at, is_disabled")
      .eq("id", ctx.dataRoomId as string)
      .maybeSingle();
    if (!room || room.workspace_id !== link.workspace_id) {
      return json(
        ctx,
        { error: "Data room not found", code: "NOT_FOUND" },
        404,
      );
    }
    if (room.is_disabled) {
      return json(
        ctx,
        { error: "Link unavailable", code: "ROOM_DISABLED" },
        410,
      );
    }
    ctx.room = room;
    return null;
  },
};

const roomGates: readonly Gate<ResolveCtx>[] = [
  linkGate("any"),
  languageGate,
  entitlementGate,
  {
    name: "link",
    run: (ctx) => {
      const resolvedDataRoomId = linkOf(ctx).data_room_id || null;
      if (!resolvedDataRoomId) {
        return json(ctx, { error: "Link not found", code: "NOT_FOUND" }, 404);
      }
      if (
        ctx.dataRoomId &&
        ctx.dataRoomId !== resolvedDataRoomId &&
        process.env.NODE_ENV !== "production"
      ) {
        console.warn(
          "[Resolve Data Room] Requested room id does not match stored id",
          {
            requestedDataRoomId: ctx.dataRoomId,
            resolvedDataRoomId,
            linkId: ctx.linkId,
          },
        );
      }
      // The stored room is the one served.
      ctx.dataRoomId = resolvedDataRoomId;
      return null;
    },
  },
  {
    name: "availability",
    run: (ctx) => revokedOrExpired(ctx, { allowConsumedOpenOnce: false }),
  },
  hostGate,
  passwordGate((ctx) => [["data_room", ctx.dataRoomId as string]]),
  {
    name: "email_verification",
    run: async (ctx) => {
      const link = linkOf(ctx);
      const cookieVerifiedEmail = readVerifiedEmail(
        ctx.req,
        "data_room",
        ctx.dataRoomId as string,
        ctx.linkId,
      );
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        cookieVerifiedEmail,
      );
      ctx.restricted = await isLinkAlcActive(ctx.supabase, ctx.linkId);
      ctx.verifiedEmail =
        allowlist.normalizedEmail ?? cookieVerifiedEmail ?? null;
      const required = requiresVerifiedViewerEmail({
        emailVerification: link.email_verification,
        ndaGate: link.nda_gate,
        collectEmailForAnalytics: link.collect_email_for_analytics,
        dynamicWatermarkEmail:
          link.apply_watermark && link.dynamic_watermark_email,
        allowlistActive: allowlist.isActive || ctx.restricted,
      });
      if (required && !ctx.verifiedEmail) return emailRequired(ctx);
      return blockedOrNotAllowed(ctx, allowlist);
    },
  },
  {
    // The room listing is filtered, not refused per file: rules that cannot
    // be loaded refuse the listing as today (403).
    name: "permissions",
    run: async (ctx) => {
      if (!ctx.restricted) return null;
      if (!ctx.verifiedEmail) return alcDenied(ctx);
      const loaded = await loadRoomLinkPermissions(ctx.supabase, {
        restricted: true,
        linkId: ctx.linkId,
        workspaceId: linkOf(ctx).workspace_id,
        viewerEmail: ctx.verifiedEmail,
      });
      if (!loaded.ok || grantsNothing(loaded.permissions)) {
        return alcDenied(ctx);
      }
      ctx.permissions = loaded.permissions;
      return null;
    },
  },
  ndaGate(
    (ctx) => ctx.verifiedEmail,
    // Only bandwidth and the room status follow the NDA step here.
    async (ctx) =>
      (
        await loadRoomStatus(
          ctx.supabase,
          ctx.dataRoomId as string,
          linkOf(ctx).workspace_id,
        )
      ).ok,
  ),
  bandwidthGate,
  roomStatusForRoom,
];

// --- Document inside a room link --------------------------------------------
// Order: link, language, entitlement, host, password, revocation (an
// open-once link this room session already spent still opens), expiry,
// document in room, room status, verified email, block and allow lists,
// room rules (nested folders), NDA, bandwidth.

const roomDocumentGates: readonly Gate<ResolveCtx>[] = [
  linkGate("data_room"),
  languageGate,
  entitlementGate,
  hostGate,
  passwordGate((ctx) => [
    ["document", ctx.documentId as string],
    ["data_room", ctx.dataRoomId as string],
  ]),
  {
    name: "availability",
    run: (ctx) => {
      const link = linkOf(ctx);
      ctx.hasConsumedOpenOnceAccess = Boolean(
        link.open_once &&
        link.revoked_at &&
        hasValidAccessCookie(
          ctx.req,
          "data_room",
          ctx.dataRoomId as string,
          ctx.linkId,
          link.password_hash,
        ),
      );
      return revokedOrExpired(ctx, { allowConsumedOpenOnce: true });
    },
  },
  {
    name: "document_in_room",
    run: async (ctx) => {
      const { data: document, error } = await ctx.supabase
        .from("documents")
        .select(
          "id, title, file_type, num_pages, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id",
        )
        .eq("id", ctx.documentId as string)
        .maybeSingle();
      if (error || !document || !documentBelongsToLink(linkOf(ctx), document)) {
        return json(
          ctx,
          { error: "Document not found", code: "NOT_FOUND" },
          404,
        );
      }
      ctx.document = document;
      return null;
    },
  },
  {
    name: "room_status",
    run: async (ctx) => {
      const status = await loadRoomStatus(
        ctx.supabase,
        ctx.dataRoomId as string,
        linkOf(ctx).workspace_id,
      );
      if (status.ok) return null;
      return status.reason === "disabled"
        ? json(ctx, { error: "Link unavailable", code: "ROOM_DISABLED" }, 410)
        : json(ctx, { error: "Data room not found", code: "NOT_FOUND" }, 404);
    },
  },
  {
    name: "email_verification",
    run: async (ctx) => {
      const link = linkOf(ctx);
      const dataRoomId = ctx.dataRoomId as string;
      const documentId = ctx.documentId as string;
      const dataRoomVerifiedEmail = readVerifiedEmail(
        ctx.req,
        "data_room",
        dataRoomId,
        ctx.linkId,
      );
      const documentScopeVerifiedEmail = readVerifiedEmail(
        ctx.req,
        "document",
        documentId,
        ctx.linkId,
      );
      const scopedVerifiedEmail = link.data_room_id
        ? dataRoomVerifiedEmail
        : (documentScopeVerifiedEmail ?? dataRoomVerifiedEmail);
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        scopedVerifiedEmail,
      );
      ctx.restricted = await isLinkAlcActive(ctx.supabase, ctx.linkId);
      ctx.normalizedScopedEmail =
        allowlist.normalizedEmail ?? scopedVerifiedEmail ?? null;
      ctx.verifiedEmail =
        ctx.normalizedScopedEmail ??
        dataRoomVerifiedEmail ??
        documentScopeVerifiedEmail ??
        null;
      ctx.ndaEmail = dataRoomVerifiedEmail;
      const required = requiresVerifiedViewerEmail({
        emailVerification: link.email_verification,
        ndaGate: link.nda_gate,
        collectEmailForAnalytics: link.collect_email_for_analytics,
        dynamicWatermarkEmail:
          link.apply_watermark && link.dynamic_watermark_email,
        allowlistActive: allowlist.isActive || ctx.restricted,
      });
      if (required && !ctx.normalizedScopedEmail) return emailRequired(ctx);
      return blockedOrNotAllowed(ctx, allowlist);
    },
  },
  {
    // One document: the nested-room rule. Rules or a folder tree that cannot
    // be loaded answer 503, never "allowed".
    name: "permissions",
    run: async (ctx) => {
      if (!ctx.restricted) return null;
      if (!ctx.normalizedScopedEmail) return alcDenied(ctx);
      const loaded = await loadRoomLinkPermissions(ctx.supabase, {
        restricted: true,
        linkId: ctx.linkId,
        workspaceId: linkOf(ctx).workspace_id,
        viewerEmail: ctx.normalizedScopedEmail,
      });
      if (!loaded.ok) {
        return json(ctx, { ...ACCESS_EVALUATION_UNAVAILABLE }, 503);
      }
      if (grantsNothing(loaded.permissions)) return alcDenied(ctx);
      ctx.permissions = loaded.permissions;
      const result = await isDocumentAllowedForRoomLink({
        supabase: ctx.supabase,
        dataRoomId: ctx.dataRoomId as string,
        document: ctx.document,
        permissions: loaded.permissions,
        treeFailureMessage: ROOM_LIST_FAILED_MESSAGE,
      });
      if (result.allowed) return null;
      if (result.reason === "unavailable") {
        console.error(
          "[public-link-access] Folders for room rules did not load",
          {
            operation: "resolve",
            linkId: ctx.linkId,
            reason: result.error.reason,
          },
        );
        return json(ctx, result.failure.body, result.failure.status);
      }
      return alcDenied(ctx);
    },
  },
  // Every other check has passed when the NDA step runs here.
  ndaGate(
    (ctx) => ctx.ndaEmail,
    () => true,
  ),
  bandwidthGate,
];

export const RESOLVE_GATES = {
  document: documentGates,
  data_room: roomGates,
  data_room_document: roomDocumentGates,
} as const;

export const decideResolve = async (input: {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  password?: string;
}): Promise<
  | ({ allowed: true; operation: "resolve" } & ResolveAccess)
  | PublicLinkAccessDenied
> => {
  const kind =
    input.documentId && input.dataRoomId
      ? "data_room_document"
      : input.documentId
        ? "document"
        : "data_room";
  const ctx: ResolveCtx = {
    req: input.req,
    supabase: input.supabase,
    linkId: input.linkId,
    documentId: input.documentId ?? null,
    dataRoomId: input.dataRoomId ?? null,
    password: input.password,
    link: null,
    publicLanguage: undefined,
    host: { domainVerified: false, verifiedDomainHost: null },
    verifiedEmail: null,
    passwordMatches: false,
    restricted: false,
    permissions: { restricted: false },
    room: null,
    document: null,
    hasConsumedOpenOnceAccess: false,
    ndaEmail: null,
    normalizedScopedEmail: null,
  };
  const denied = await runGates(ctx, RESOLVE_GATES[kind]);
  if (denied) return denied;

  const common = {
    allowed: true as const,
    operation: "resolve" as const,
    link: linkOf(ctx),
    publicLanguage: languageOf(ctx),
    host: ctx.host,
    verifiedEmail: ctx.verifiedEmail,
  };
  if (kind === "document") {
    return {
      ...common,
      kind,
      documentId: ctx.documentId as string,
      passwordMatches: ctx.passwordMatches,
    };
  }
  if (kind === "data_room") {
    return {
      ...common,
      kind,
      dataRoomId: ctx.dataRoomId as string,
      room: ctx.room as ResolveRoomAccess["room"],
      permissions: ctx.permissions,
    };
  }
  return {
    ...common,
    kind,
    documentId: ctx.documentId as string,
    dataRoomId: ctx.dataRoomId as string,
    document: ctx.document as ResolveRoomDocument,
    hasConsumedOpenOnceAccess: ctx.hasConsumedOpenOnceAccess,
  };
};
