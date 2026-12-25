import type { NextRequest } from "next/server";
import {
  requiresVerifiedViewerEmail,
  shouldPersistViewerEmail,
} from "@/lib/publicLinkEmailPolicy";
import {
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import {
  fetchLinkAllowlistStatus,
  isLinkAllowlistAccessDenied,
} from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  isAlcSeedEmpty,
  isLinkAlcActive,
  readLinkAlcActive,
} from "@/server/linkAlc";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { resolveEffectivePublicLanguage } from "@/modules/public-links/server/settings";
import type { PublicLanguage } from "@/modules/public-links/types";
import type {
  CommentOperation,
  CommentsAccess,
  EventsAccess,
  NdaSignAccess,
  NdaStatusAccess,
  OtpAccess,
  PublicEventsAccessContext,
  PublicLinkAccessDenied,
  PublicLinkRow,
  ServiceClient,
} from "./accessDecisionTypes";
import {
  denyJson,
  documentBelongsToLink,
  findNdaSignature,
  hasValidAccessCookie,
  loadRoomStatus,
  readEmailCookiePayload,
  readVerifiedEmail,
  ROOM_DISABLED_CODE,
  ROOM_DISABLED_ERROR,
  ROOM_DISABLED_STATUS,
  runGates,
  withLanguage,
  type EmailCookiePayload,
  type Gate,
} from "./accessGates";
import {
  blockedOrNotAllowed,
  documentPasswordBeforeNda,
  linkHostGate,
  otpLinkUnavailability,
  passwordGate,
  revokedOrExpired,
  type LinkStepCtx,
} from "./accessResolveOperation";

/**
 * Gate lists of the operations around the viewer's identity and activity:
 * `otp`, `nda.status`, `nda.sign`, `events` and the comment operations.
 * `otp` and `nda.status` return no file, URL or content, so they have no
 * room-status gate; `nda.sign` keeps its own, after the checks `resolve`
 * runs before its NDA step.
 */

type ResourceScope = {
  resourceType: PublicResourceType;
  resourceId: string;
  resourceColumn: "document_id" | "data_room_id";
};

const scopeOf = (input: {
  documentId?: string;
  dataRoomId?: string;
}): ResourceScope =>
  input.documentId
    ? {
        resourceType: "document",
        resourceId: input.documentId,
        resourceColumn: "document_id",
      }
    : {
        resourceType: "data_room",
        resourceId: input.dataRoomId as string,
        resourceColumn: "data_room_id",
      };

type IdentityCtx = ResourceScope & {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  link: PublicLinkRow | null;
  publicLanguage: PublicLanguage | null;
  emailPayload: EmailCookiePayload | null;
};

const linkOf = (ctx: { link: PublicLinkRow | null }): PublicLinkRow => {
  if (!ctx.link) throw new Error("public-link access: link gate missing");
  return ctx.link;
};

const lookupLink = async (ctx: IdentityCtx) =>
  ctx.supabase
    .from("links")
    .select("*")
    .eq("id", ctx.linkId)
    .eq(ctx.resourceColumn, ctx.resourceId)
    .maybeSingle();

const languageGate: Gate<IdentityCtx> = {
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

const entitlementGate: Gate<IdentityCtx> = {
  name: "entitlement",
  run: async (ctx) =>
    (await hasWorkspaceEntitlement(linkOf(ctx).workspace_id))
      ? null
      : denyJson({ error: "Link not found", code: "NOT_FOUND" }, 404),
};

/** The NDA routes read the verified-email cookie of the request's scope. */
const emailCookieGate = (missingMessage: string): Gate<IdentityCtx> => ({
  name: "email_verification",
  run: (ctx) => {
    const value = ctx.req.cookies.get(
      getEmailCookieKey(ctx.resourceType, ctx.resourceId, ctx.linkId),
    )?.value;
    if (!value) return denyJson({ error: missingMessage }, 401);
    ctx.emailPayload = readEmailCookiePayload(
      ctx.req,
      ctx.resourceType,
      ctx.resourceId,
      ctx.linkId,
    );
    return ctx.emailPayload
      ? null
      : denyJson({ error: "Invalid or expired verification" }, 401);
  },
});

/**
 * Room rules on a room link that has them: the block list refuses, and rules
 * that cannot be loaded or grant nothing refuse (403, as today).
 */
const evaluateNdaRoomRules = async (
  ctx: IdentityCtx,
): Promise<PublicLinkAccessDenied | null> => {
  const email = (ctx.emailPayload as EmailCookiePayload).email;
  const allowlist = await fetchLinkAllowlistStatus(
    ctx.supabase,
    ctx.linkId,
    email,
  );
  if (allowlist.isActive && allowlist.emailBlocked === true) {
    return denyJson(
      { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
      403,
    );
  }
  const seeds = await fetchLinkAlcViewerSeeds(ctx.supabase, {
    linkId: ctx.linkId,
    workspaceId: linkOf(ctx).workspace_id,
    viewerEmail: allowlist.normalizedEmail ?? email,
  }).catch((error) => {
    console.error("[public-link-access] Failed to evaluate room rules", {
      linkId: ctx.linkId,
      error,
    });
    return null;
  });
  return !seeds || isAlcSeedEmpty(seeds)
    ? denyJson({ error: "Access denied", code: "ALC_NOT_ALLOWED" }, 403)
    : null;
};

/** Room rules on the NDA status route. */
const ndaRoomRulesGate: Gate<IdentityCtx> = {
  name: "permissions",
  run: async (ctx) => {
    if (ctx.resourceType !== "data_room") return null;
    if (!(await isLinkAlcActive(ctx.supabase, ctx.linkId))) return null;
    return evaluateNdaRoomRules(ctx);
  },
};

const createIdentityCtx = (input: {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
}): IdentityCtx => ({
  ...scopeOf(input),
  req: input.req,
  supabase: input.supabase,
  linkId: input.linkId,
  link: null,
  publicLanguage: null,
  emailPayload: null,
});

// --- otp ---------------------------------------------------------------------
// No availability or room-status gate: asking for a code happens before
// verification and returns no content.

type OtpCtx = IdentityCtx & { email: string; emailForOtp: string };

const otpGates: readonly Gate<OtpCtx>[] = [
  {
    name: "link",
    run: async (ctx) => {
      const { data } = await lookupLink(ctx);
      if (!data) return denyJson({ error: "Link not found" }, 404);
      ctx.link = data;
      return null;
    },
  },
  languageGate,
  entitlementGate,
  {
    // A revoked or expired link sends no code and checks none.
    name: "availability",
    run: (ctx) => {
      const code = otpLinkUnavailability({
        req: ctx.req,
        link: linkOf(ctx),
        resourceType: ctx.resourceType,
        resourceId: ctx.resourceId,
        linkId: ctx.linkId,
      });
      if (!code) return null;
      return denyJson(
        withLanguage(
          { error: code === "REVOKED" ? "Link revoked" : "Link expired", code },
          ctx.publicLanguage ?? undefined,
        ),
        410,
      );
    },
  },
  {
    name: "allow_list",
    run: async (ctx) => {
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        ctx.email,
      );
      const restricted =
        ctx.resourceType === "data_room"
          ? await isLinkAlcActive(ctx.supabase, ctx.linkId)
          : false;
      const notAllowed = () =>
        denyJson(
          {
            error: "Email not allowed for this link",
            code: "EMAIL_NOT_ALLOWED",
          },
          403,
        );
      if (restricted) {
        // Room rules ignore the allow list but keep the block list.
        if (allowlist.isActive && allowlist.emailBlocked === true) {
          return notAllowed();
        }
      } else if (allowlist.isActive && allowlist.emailAllowed === false) {
        return notAllowed();
      }
      ctx.emailForOtp = allowlist.normalizedEmail ?? ctx.email;
      return null;
    },
  },
];

export const decideOtp = async (input: {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  email: string;
}): Promise<
  ({ allowed: true; operation: "otp" } & OtpAccess) | PublicLinkAccessDenied
> => {
  const ctx: OtpCtx = {
    ...createIdentityCtx(input),
    email: input.email,
    emailForOtp: input.email,
  };
  const denied = await runGates(ctx, otpGates);
  if (denied) return denied;
  return {
    allowed: true,
    operation: "otp",
    link: linkOf(ctx),
    publicLanguage: ctx.publicLanguage as PublicLanguage,
    emailForOtp: ctx.emailForOtp,
  };
};

// --- nda.status ----------------------------------------------------------------
// A status read of the viewer's own signature: no room-status gate.

const ndaStatusGates: readonly Gate<IdentityCtx>[] = [
  {
    name: "link",
    run: async (ctx) => {
      const { data, error } = await lookupLink(ctx);
      if (error) {
        console.error("[public-link-access] NDA status link lookup failed", {
          linkId: ctx.linkId,
          error,
        });
        return denyJson({ error: "Internal server error" }, 500);
      }
      if (!data) {
        return denyJson({ error: "Link not found", code: "NOT_FOUND" }, 404);
      }
      ctx.link = data;
      return null;
    },
  },
  languageGate,
  entitlementGate,
  emailCookieGate("Not verified"),
  ndaRoomRulesGate,
];

export const decideNdaStatus = async (input: {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
}): Promise<
  | ({ allowed: true; operation: "nda.status" } & NdaStatusAccess)
  | PublicLinkAccessDenied
> => {
  const ctx = createIdentityCtx(input);
  const denied = await runGates(ctx, ndaStatusGates);
  if (denied) return denied;
  return {
    allowed: true,
    operation: "nda.status",
    link: linkOf(ctx),
    publicLanguage: ctx.publicLanguage as PublicLanguage,
    email: (ctx.emailPayload as EmailCookiePayload).email,
  };
};

// --- nda.sign ----------------------------------------------------------------
// Signing stores a signature and emails the signed PDF with the real name,
// so the checks `resolve` runs before its NDA step run first, in its order,
// with its answers. Document link: link, language, entitlement, host,
// verified email, allow list (and the link's revocation and expiry, which
// `resolve` judges after the NDA step), then the password when the link has
// both an NDA and a password (`documentPasswordBeforeNda`). Room link: link,
// language, entitlement, revocation, expiry, host, password, verified email,
// block and allow lists, room rules. On other document links the password
// follows the NDA step, so it is not asked for there.

type NdaSignCtx = IdentityCtx &
  Omit<LinkStepCtx, keyof IdentityCtx> & {
    template: string;
    resource: NdaSignAccess["resource"] | null;
  };

const ndaSignRoomPasswordGate = passwordGate<NdaSignCtx>((ctx) => [
  ["data_room", ctx.resourceId],
]);

const ndaSignDocumentPasswordGate = passwordGate<NdaSignCtx>((ctx) => [
  ["document", ctx.resourceId],
]);

const ndaSignGates: readonly Gate<NdaSignCtx>[] = [
  {
    name: "link",
    run: async (ctx) => {
      const { data } = await lookupLink(ctx);
      if (!data) return denyJson({ error: "Link not found" }, 404);
      ctx.link = data;
      return null;
    },
  },
  languageGate,
  entitlementGate,
  {
    name: "availability",
    run: (ctx) => revokedOrExpired(ctx, { allowConsumedOpenOnce: false }),
  },
  linkHostGate<NdaSignCtx>(),
  {
    name: "password",
    run: (ctx) =>
      ctx.resourceType === "data_room"
        ? ndaSignRoomPasswordGate.run(ctx)
        : null,
  },
  emailCookieGate("Email verification required"),
  {
    name: "allow_list",
    run: async (ctx) => {
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        (ctx.emailPayload as EmailCookiePayload).email,
      );
      if (ctx.resourceType === "data_room") {
        // One read of the room rules serves this step and the room-rules
        // step, so the two cannot disagree. A read that fails refuses.
        const rules = await readLinkAlcActive(ctx.supabase, ctx.linkId);
        if (rules.failed) {
          return denyJson(
            withLanguage(
              { error: "Access denied", code: "ALC_NOT_ALLOWED" },
              ctx.publicLanguage ?? undefined,
            ),
            403,
          );
        }
        ctx.restricted = rules.active;
        return blockedOrNotAllowed(ctx, allowlist);
      }
      return allowlist.isActive && allowlist.emailAllowed === false
        ? denyJson(
            withLanguage(
              { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
              ctx.publicLanguage ?? undefined,
            ),
            403,
          )
        : null;
    },
  },
  {
    // A document link with both an NDA and a password asks for the password
    // before signing, as `resolve` does: a missing or wrong password stores
    // no signature and sends no email.
    name: "password_before_nda",
    run: (ctx) =>
      ctx.resourceType === "document" && documentPasswordBeforeNda(linkOf(ctx))
        ? ndaSignDocumentPasswordGate.run(ctx)
        : null,
  },
  {
    name: "nda_template",
    run: (ctx) => {
      const template = linkOf(ctx).nda_template_snapshot_html?.trim();
      if (!template) {
        return denyJson({ error: "NDA template is required" }, 400);
      }
      ctx.template = template;
      return null;
    },
  },
  {
    // Judged on the room-rules read of the allow-list step.
    name: "permissions",
    run: (ctx) =>
      ctx.resourceType === "data_room" && ctx.restricted
        ? evaluateNdaRoomRules(ctx)
        : null,
  },
  {
    name: "resource",
    run: async (ctx) => {
      const isDocument = ctx.resourceType === "document";
      const record = isDocument
        ? await ctx.supabase
            .from("documents")
            .select("title, workspace_id, data_room_id")
            .eq("id", ctx.resourceId)
            .maybeSingle()
            .then(({ data }) =>
              data
                ? {
                    title: data.title,
                    workspaceId: data.workspace_id,
                    dataRoomId: data.data_room_id,
                    isDisabled: false,
                  }
                : null,
            )
        : await ctx.supabase
            .from("data_rooms")
            .select("name, workspace_id, is_disabled")
            .eq("id", ctx.resourceId)
            .maybeSingle()
            .then(({ data }) =>
              data
                ? {
                    title: data.name,
                    workspaceId: data.workspace_id,
                    dataRoomId: ctx.resourceId,
                    isDisabled: data.is_disabled,
                  }
                : null,
            );
      if (!record) {
        return denyJson(
          { error: isDocument ? "Document not found" : "Data room not found" },
          404,
        );
      }
      if (!record.workspaceId) {
        return denyJson(
          { error: "Resource has no workspace", code: "INVALID_STATE" },
          500,
        );
      }
      if (
        !documentBelongsToLink(linkOf(ctx), {
          workspace_id: record.workspaceId,
          data_room_id: record.dataRoomId,
        })
      ) {
        return denyJson({ error: "Resource mismatch", code: "NOT_FOUND" }, 404);
      }
      // The signing route's own answer for a disabled room (kept as is).
      if (!isDocument && record.isDisabled) {
        return denyJson(
          { error: "Data room disabled", code: ROOM_DISABLED_CODE },
          ROOM_DISABLED_STATUS,
        );
      }
      ctx.resource = { title: record.title, workspaceId: record.workspaceId };
      return null;
    },
  },
];

export const decideNdaSign = async (input: {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  /** The link's password, when no access cookie proves it. */
  password?: string;
}): Promise<
  | ({ allowed: true; operation: "nda.sign" } & NdaSignAccess)
  | PublicLinkAccessDenied
> => {
  const ctx: NdaSignCtx = {
    ...createIdentityCtx(input),
    host: { domainVerified: false, verifiedDomainHost: null },
    password: input.password,
    passwordMatches: false,
    hasConsumedOpenOnceAccess: false,
    restricted: false,
    template: "",
    resource: null,
  };
  const denied = await runGates(ctx, ndaSignGates);
  if (denied) return denied;
  return {
    allowed: true,
    operation: "nda.sign",
    link: linkOf(ctx),
    publicLanguage: ctx.publicLanguage as PublicLanguage,
    email: (ctx.emailPayload as EmailCookiePayload).email,
    ndaTemplateSnapshotHtml: ctx.template,
    resource: ctx.resource as NdaSignAccess["resource"],
  };
};

// --- events --------------------------------------------------------------------
// The analytics and feedback route answers `{ error, code }`.

type EventsCtx = {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  resourceId: string;
  link: PublicLinkRow | null;
  document: {
    id: string;
    workspace_id: string;
    data_room_id: string | null;
    file_type: string;
    storage_path: string;
  } | null;
  roomWorkspaceId: string | null;
  /** The document is reached through its room's link. */
  roomContext: boolean;
  verifiedEmail: string | null;
};

const eventsError = (
  status: number,
  code: string,
  message: string,
): PublicLinkAccessDenied => denyJson({ error: message, code }, status);

const eventsAvailability: Gate<EventsCtx> = {
  name: "availability",
  run: (ctx) => {
    const availabilityError = getPublicLinkAvailabilityError(linkOf(ctx));
    return availabilityError
      ? eventsError(
          availabilityError.status,
          availabilityError.code,
          availabilityError.error,
        )
      : null;
  },
};

const eventsEntitlement: Gate<EventsCtx> = {
  name: "entitlement",
  run: async (ctx) =>
    (await hasWorkspaceEntitlement(linkOf(ctx).workspace_id))
      ? null
      : eventsError(404, "LINK_NOT_FOUND", "Link not found"),
};

const eventsAccessCookie = (
  resourceType: PublicResourceType,
): Gate<EventsCtx> => ({
  name: "access_cookie",
  run: (ctx) =>
    hasValidAccessCookie(
      ctx.req,
      resourceType,
      ctx.resourceId,
      ctx.linkId,
      linkOf(ctx).password_hash,
    )
      ? null
      : eventsError(
          401,
          "ACCESS_CONFIRMATION_REQUIRED",
          "Access confirmation required",
        ),
});

const eventsEmailAndLists = (
  emailOf: (ctx: EventsCtx) => string | null,
  restrictedOf: (ctx: EventsCtx) => Promise<boolean>,
): Gate<EventsCtx> => ({
  name: "email_verification",
  run: async (ctx) => {
    const link = linkOf(ctx);
    const resolvedEmail = emailOf(ctx);
    const allowlist = await fetchLinkAllowlistStatus(
      ctx.supabase,
      link.id,
      resolvedEmail,
    );
    const restricted = await restrictedOf(ctx);
    const required = requiresVerifiedViewerEmail({
      emailVerification: link.email_verification,
      ndaGate: link.nda_gate,
      collectEmailForAnalytics: link.collect_email_for_analytics,
      dynamicWatermarkEmail:
        link.apply_watermark && link.dynamic_watermark_email,
      allowlistActive: allowlist.isActive || restricted,
    });
    ctx.verifiedEmail = allowlist.normalizedEmail ?? resolvedEmail ?? null;
    if (required && !ctx.verifiedEmail) {
      return eventsError(
        401,
        "EMAIL_VERIFICATION_REQUIRED",
        "Email verification required",
      );
    }
    if (allowlist.isActive && allowlist.emailAllowed === false) {
      return eventsError(
        403,
        "EMAIL_NOT_ALLOWED",
        "Email not allowed for this link",
      );
    }
    return null;
  },
});

const eventsRoomStatus = (
  roomIdOf: (ctx: EventsCtx) => string | null,
): Gate<EventsCtx> => ({
  name: "room_status",
  run: async (ctx) => {
    const dataRoomId = roomIdOf(ctx);
    if (!dataRoomId) return null;
    const status = await loadRoomStatus(
      ctx.supabase,
      dataRoomId,
      linkOf(ctx).workspace_id,
    );
    if (status.ok) return null;
    return status.reason === "disabled"
      ? eventsError(
          ROOM_DISABLED_STATUS,
          ROOM_DISABLED_CODE,
          ROOM_DISABLED_ERROR,
        )
      : eventsError(404, "DATA_ROOM_NOT_FOUND", "Data room not found");
  },
});

const eventsDocumentGates: readonly Gate<EventsCtx>[] = [
  {
    name: "link",
    run: async (ctx) => {
      const { data } = await ctx.supabase
        .from("links")
        .select("*")
        .eq("id", ctx.linkId)
        .maybeSingle();
      if (!data) return eventsError(404, "LINK_NOT_FOUND", "Link not found");
      ctx.link = data;
      return null;
    },
  },
  eventsAvailability,
  {
    name: "resource",
    run: async (ctx) => {
      const { data } = await ctx.supabase
        .from("documents")
        .select("id, workspace_id, data_room_id, file_type, storage_path")
        .eq("id", ctx.resourceId)
        .maybeSingle();
      if (!data) {
        return eventsError(404, "DOCUMENT_NOT_FOUND", "Document not found");
      }
      ctx.document = data;
      return null;
    },
  },
  {
    name: "document_in_room",
    run: (ctx) => {
      const link = linkOf(ctx);
      const document = ctx.document as NonNullable<EventsCtx["document"]>;
      const isDocumentLink = link.document_id === ctx.resourceId;
      ctx.roomContext =
        Boolean(link.data_room_id) &&
        Boolean(document.data_room_id) &&
        link.data_room_id === document.data_room_id;
      return (isDocumentLink || ctx.roomContext) &&
        documentBelongsToLink(link, document)
        ? null
        : eventsError(404, "LINK_NOT_FOUND", "Link not found");
    },
  },
  eventsEntitlement,
  eventsAccessCookie("document"),
  eventsEmailAndLists(
    (ctx) => {
      const link = linkOf(ctx);
      const documentScopeEmail = readVerifiedEmail(
        ctx.req,
        "document",
        ctx.resourceId,
        ctx.linkId,
      );
      const dataRoomScopeEmail =
        ctx.roomContext && link.data_room_id
          ? readVerifiedEmail(
              ctx.req,
              "data_room",
              link.data_room_id,
              ctx.linkId,
            )
          : null;
      return documentScopeEmail ?? dataRoomScopeEmail ?? null;
    },
    async (ctx) =>
      ctx.roomContext && (await isLinkAlcActive(ctx.supabase, linkOf(ctx).id)),
  ),
  {
    name: "nda",
    run: async (ctx) => {
      const link = linkOf(ctx);
      if (!link.nda_gate || !ctx.verifiedEmail) return null;
      const signature = await findNdaSignature(
        ctx.supabase,
        link.id,
        ctx.verifiedEmail,
      );
      return signature
        ? null
        : eventsError(403, "NDA_SIGNATURE_REQUIRED", "NDA signature required");
    },
  },
  eventsRoomStatus((ctx) =>
    ctx.roomContext ? linkOf(ctx).data_room_id : null,
  ),
];

const eventsRoomGates: readonly Gate<EventsCtx>[] = [
  {
    name: "link",
    run: async (ctx) => {
      const { data } = await ctx.supabase
        .from("links")
        .select("*")
        .eq("id", ctx.linkId)
        .eq("data_room_id", ctx.resourceId)
        .maybeSingle();
      if (!data) return eventsError(404, "LINK_NOT_FOUND", "Link not found");
      ctx.link = data;
      return null;
    },
  },
  eventsAvailability,
  {
    name: "resource",
    run: async (ctx) => {
      const { data } = await ctx.supabase
        .from("data_rooms")
        .select("id, workspace_id")
        .eq("id", ctx.resourceId)
        .maybeSingle();
      if (!data) {
        return eventsError(404, "DATA_ROOM_NOT_FOUND", "Data room not found");
      }
      ctx.roomWorkspaceId = data.workspace_id;
      return null;
    },
  },
  eventsEntitlement,
  eventsAccessCookie("data_room"),
  eventsEmailAndLists(
    (ctx) =>
      readVerifiedEmail(ctx.req, "data_room", ctx.resourceId, ctx.linkId),
    (ctx) => isLinkAlcActive(ctx.supabase, linkOf(ctx).id),
  ),
  eventsRoomStatus((ctx) => ctx.resourceId),
];

export const EVENTS_GATES = {
  document: eventsDocumentGates,
  data_room: eventsRoomGates,
} as const;

export const decideEvents = async (input: {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  resourceId: string;
  resourceType: string;
}): Promise<
  | ({ allowed: true; operation: "events" } & EventsAccess)
  | PublicLinkAccessDenied
> => {
  if (input.resourceType !== "document" && input.resourceType !== "data_room") {
    return eventsError(
      400,
      "UNSUPPORTED_RESOURCE_TYPE",
      "Unsupported resource type for public analytics",
    );
  }
  const ctx: EventsCtx = {
    req: input.req,
    supabase: input.supabase,
    linkId: input.linkId,
    resourceId: input.resourceId,
    link: null,
    document: null,
    roomWorkspaceId: null,
    roomContext: false,
    verifiedEmail: null,
  };
  const denied = await runGates(ctx, EVENTS_GATES[input.resourceType]);
  if (denied) return denied;
  const link = linkOf(ctx);
  const collectEmailForAnalytics = shouldPersistViewerEmail({
    collectEmailForAnalytics: Boolean(link.collect_email_for_analytics),
    verifiedEmail: ctx.verifiedEmail,
  });
  const context: PublicEventsAccessContext =
    input.resourceType === "document"
      ? {
          workspaceId: (ctx.document as NonNullable<EventsCtx["document"]>)
            .workspace_id,
          verifiedEmail: ctx.verifiedEmail,
          collectEmailForAnalytics,
          showFeedback: Boolean(link.show_feedback),
          linkResourceType: link.data_room_id ? "data_room" : "document",
          documentFileType: ctx.document?.file_type,
          documentStoragePath: ctx.document?.storage_path,
        }
      : {
          workspaceId: ctx.roomWorkspaceId as string,
          verifiedEmail: ctx.verifiedEmail,
          collectEmailForAnalytics,
          showFeedback: Boolean(link.show_feedback),
          linkResourceType: "data_room",
        };
  return {
    allowed: true,
    operation: "events",
    context,
    linkPasswordHash: link.password_hash,
  };
};

// --- comments ------------------------------------------------------------------
// Variant (a): link found, availability, workspace entitlement, comments
// option, access cookie, allow list, verified email where the link requires
// it, NDA signature with a ready PDF where the link has an NDA, room status,
// document in the link's workspace and room.
// The answers use the comment routes' `{ error, code }` shape.

type CommentsCtx = {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId: string;
  link: PublicLinkRow | null;
  verifiedEmail: string | null;
  allowlistActive: boolean;
};

const commentsError = (
  status: number,
  code: string,
  message: string,
): PublicLinkAccessDenied => denyJson({ error: message, code }, status);

const commentGates: readonly Gate<CommentsCtx>[] = [
  {
    name: "link",
    run: async (ctx) => {
      const { data, error } = await ctx.supabase
        .from("links")
        .select("*")
        .eq("id", ctx.linkId)
        .eq("document_id", ctx.documentId)
        .maybeSingle();
      if (error || !data) {
        return commentsError(404, "LINK_NOT_FOUND", "Link not found");
      }
      ctx.link = data;
      return null;
    },
  },
  {
    name: "availability",
    run: (ctx) => {
      const availabilityError = getPublicLinkAvailabilityError(linkOf(ctx));
      return availabilityError
        ? commentsError(
            availabilityError.status,
            availabilityError.code,
            availabilityError.error,
          )
        : null;
    },
  },
  {
    name: "entitlement",
    run: async (ctx) =>
      (await hasWorkspaceEntitlement(linkOf(ctx).workspace_id))
        ? null
        : commentsError(404, "LINK_NOT_FOUND", "Link not found"),
  },
  {
    name: "comments_option",
    run: (ctx) =>
      linkOf(ctx).comments_enabled
        ? null
        : commentsError(
            403,
            "COMMENTS_DISABLED",
            "Comments are disabled for this link",
          ),
  },
  {
    name: "access_cookie",
    run: (ctx) =>
      hasValidAccessCookie(
        ctx.req,
        "document",
        ctx.documentId,
        ctx.linkId,
        linkOf(ctx).password_hash,
      )
        ? null
        : commentsError(
            401,
            "ACCESS_CONFIRMATION_REQUIRED",
            "Access confirmation required",
          ),
  },
  {
    name: "allow_list",
    run: async (ctx) => {
      const link = linkOf(ctx);
      const documentScopeEmail = readVerifiedEmail(
        ctx.req,
        "document",
        ctx.documentId,
        ctx.linkId,
      );
      const dataRoomScopeEmail = link.data_room_id
        ? readVerifiedEmail(ctx.req, "data_room", link.data_room_id, ctx.linkId)
        : null;
      const verifiedEmail = documentScopeEmail ?? dataRoomScopeEmail ?? null;
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        verifiedEmail,
      );
      ctx.allowlistActive = allowlist.isActive;
      ctx.verifiedEmail = allowlist.normalizedEmail ?? verifiedEmail ?? null;
      return isLinkAllowlistAccessDenied(allowlist)
        ? commentsError(
            403,
            "EMAIL_NOT_ALLOWED",
            "Email not allowed for this link",
          )
        : null;
    },
  },
  {
    name: "email_verification",
    run: (ctx) => {
      const link = linkOf(ctx);
      const required = requiresVerifiedViewerEmail({
        emailVerification: link.email_verification,
        ndaGate: link.nda_gate,
        collectEmailForAnalytics: link.collect_email_for_analytics,
        dynamicWatermarkEmail:
          link.apply_watermark && link.dynamic_watermark_email,
        allowlistActive: ctx.allowlistActive,
      });
      return required && !ctx.verifiedEmail
        ? commentsError(
            401,
            "EMAIL_VERIFICATION_REQUIRED",
            "Email verification required",
          )
        : null;
    },
  },
  {
    name: "nda",
    run: async (ctx) => {
      const link = linkOf(ctx);
      if (!link.nda_gate) return null;
      if (!ctx.verifiedEmail) {
        return commentsError(
          401,
          "EMAIL_VERIFICATION_REQUIRED",
          "Email verification required",
        );
      }
      const signature = await findNdaSignature(
        ctx.supabase,
        ctx.linkId,
        ctx.verifiedEmail,
      );
      if (!signature) {
        return commentsError(
          403,
          "NDA_SIGNATURE_REQUIRED",
          "NDA signature required",
        );
      }
      if (!signature.signed_pdf_path) {
        return commentsError(
          403,
          "NDA_PDF_PENDING",
          "Signed NDA is being prepared",
        );
      }
      return null;
    },
  },
  {
    name: "room_status",
    run: async (ctx) => {
      const dataRoomId = linkOf(ctx).data_room_id;
      if (!dataRoomId) return null;
      const status = await loadRoomStatus(
        ctx.supabase,
        dataRoomId,
        linkOf(ctx).workspace_id,
      );
      if (status.ok) return null;
      return status.reason === "disabled"
        ? commentsError(
            ROOM_DISABLED_STATUS,
            ROOM_DISABLED_CODE,
            ROOM_DISABLED_ERROR,
          )
        : commentsError(404, "NOT_FOUND", "Data room not found");
    },
  },
  {
    name: "document_in_room",
    run: async (ctx) => {
      const { data } = await ctx.supabase
        .from("documents")
        .select("workspace_id, data_room_id")
        .eq("id", ctx.documentId)
        .maybeSingle();
      return data && documentBelongsToLink(linkOf(ctx), data)
        ? null
        : commentsError(404, "LINK_NOT_FOUND", "Link not found");
    },
  },
];

export const COMMENT_GATES = commentGates;

export const decideComments = async <Op extends CommentOperation>(
  operation: Op,
  input: {
    req: NextRequest;
    supabase: ServiceClient;
    linkId: string;
    documentId: string;
  },
): Promise<
  ({ allowed: true; operation: Op } & CommentsAccess) | PublicLinkAccessDenied
> => {
  const ctx: CommentsCtx = {
    req: input.req,
    supabase: input.supabase,
    linkId: input.linkId,
    documentId: input.documentId,
    link: null,
    verifiedEmail: null,
    allowlistActive: false,
  };
  const denied = await runGates(ctx, commentGates);
  if (denied) return denied;
  return {
    allowed: true,
    operation,
    link: linkOf(ctx),
    documentId: input.documentId,
    verifiedEmail: ctx.verifiedEmail,
  };
};

export const OTP_GATES = otpGates;
export const NDA_STATUS_GATES = ndaStatusGates;
export const NDA_SIGN_GATES = ndaSignGates;
