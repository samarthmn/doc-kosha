import type { NextRequest } from "next/server";
import {
  fetchAllRows,
  loadWholeLists,
  ROOM_LIST_MAX_ROWS,
} from "@/lib/pagedQuery";
import { requiresVerifiedViewerEmail } from "@/lib/publicLinkEmailPolicy";
import {
  getAccessCookieKey,
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { isLinkAccessCookieValid } from "@/server/linkAccessCookie";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import { isLinkAlcActive } from "@/server/linkAlc";
import { getPublicLinkAvailabilityError } from "@/server/publicLinkAvailability";
import { createPublicFileInfrastructureFailureResponse } from "@/server/publicFileRouteDiagnostics";
import { isWatermarkEligibleDocument } from "@/server/watermarkPolicy";
import { evaluateWorkspaceBandwidthLimit } from "@/server/workspaceUsage";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import type {
  DocumentContentOperation,
  PublicLinkAccessDenied,
  PublicLinkDocumentRow,
  PublicLinkRoomRow,
  PublicLinkRow,
  PublicLinkViewer,
  RoomListDocument,
  RoomListFolder,
  RoomZipOperation,
  ServiceClient,
} from "./accessDecisionTypes";
import {
  denyJson,
  documentBelongsToLink,
  denyResponse,
  findNdaSignature,
  loadRoomStatus,
  readEmailCookiePayload,
  roomStatusBody,
  roomStatusStatus,
  runGates,
  type EmailCookiePayload,
  type Gate,
} from "./accessGates";
import {
  filterRoomLinkContent,
  grantsNothing,
  isDocumentAllowedForRoomLink,
  loadRoomLinkPermissions,
  ROOM_LIST_FAILED_MESSAGE,
  type RoomLinkPermissions,
} from "./roomLinkDocuments";

/**
 * Gate lists of the operations that return a file, a URL to one, or a room's
 * files: `file`, `signed-url`, `download`, `download-merged`, `download-zip`,
 * `room-zip.*` and `watermark`. Each list is today's order in its route; the
 * room-status gate sits after the identity gates and before any resource
 * lookup.
 */

type ContentOperation =
  | DocumentContentOperation
  | "download-merged"
  | "download-zip"
  | RoomZipOperation;

type AllowlistStatus = Awaited<ReturnType<typeof fetchLinkAllowlistStatus>>;

type ContentCtx = {
  operation: ContentOperation | "watermark";
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId: string | null;
  dataRoomId: string | null;
  requestId: string;
  resourceType: PublicResourceType;
  resourceId: string;
  resourceColumn: "document_id" | "data_room_id";
  accessCookieName: string;
  emailCookieName: string;
  link: PublicLinkRow | null;
  emailPayload: EmailCookiePayload | null;
  allowlist: AllowlistStatus | null;
  /** The link has per-viewer room rules. */
  restricted: boolean;
  verifiedEmail: string | null;
  room: PublicLinkRoomRow | null;
  document: PublicLinkDocumentRow | null;
  permissions: RoomLinkPermissions | null;
  folders: RoomListFolder[];
  documents: RoomListDocument[];
};

const DOCUMENT_COLUMNS =
  "id, title, file_type, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id, size_bytes";
const ROOM_LIST_DOCUMENT_COLUMNS =
  "id, title, file_type, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id";
const ACCESS_EVALUATION_UNAVAILABLE = {
  error: "Access evaluation is temporarily unavailable",
  code: "ACCESS_EVALUATION_UNAVAILABLE",
} as const;

const linkOf = (ctx: ContentCtx): PublicLinkRow => {
  if (!ctx.link) throw new Error("public-link access: link gate missing");
  return ctx.link;
};

const createContext = (input: {
  operation: ContentCtx["operation"];
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  requestId?: string;
}): ContentCtx => {
  const resourceType: PublicResourceType = input.dataRoomId
    ? "data_room"
    : "document";
  const resourceId = (input.dataRoomId ?? input.documentId) as string;
  return {
    operation: input.operation,
    req: input.req,
    supabase: input.supabase,
    linkId: input.linkId,
    documentId: input.documentId ?? null,
    dataRoomId: input.dataRoomId ?? null,
    requestId: input.requestId ?? crypto.randomUUID(),
    resourceType,
    resourceId,
    resourceColumn: input.dataRoomId ? "data_room_id" : "document_id",
    accessCookieName: getAccessCookieKey(
      resourceType,
      resourceId,
      input.linkId,
    ),
    emailCookieName: getEmailCookieKey(resourceType, resourceId, input.linkId),
    link: null,
    emailPayload: null,
    allowlist: null,
    restricted: false,
    verifiedEmail: null,
    room: null,
    document: null,
    permissions: null,
    folders: [],
    documents: [],
  };
};

const viewerOf = (ctx: ContentCtx): PublicLinkViewer => ({
  resourceType: ctx.resourceType,
  resourceId: ctx.resourceId,
  accessCookieName: ctx.accessCookieName,
  emailCookieName: ctx.emailCookieName,
  verifiedEmail: ctx.verifiedEmail,
});

// --- Gates shared by the content operations --------------------------------

const linkGate: Gate<ContentCtx> = {
  name: "link",
  run: async (ctx) => {
    const { data } = await ctx.supabase
      .from("links")
      .select("*")
      .eq("id", ctx.linkId)
      .eq(ctx.resourceColumn, ctx.resourceId)
      .maybeSingle();
    if (!data) return denyJson({ error: "Link not found" }, 404);
    ctx.link = data;
    return null;
  },
};

const availabilityGate: Gate<ContentCtx> = {
  name: "availability",
  run: (ctx) => {
    const availabilityError = getPublicLinkAvailabilityError(linkOf(ctx));
    if (!availabilityError) return null;
    const { status, ...payload } = availabilityError;
    return denyJson(payload, status);
  },
};

/** `file` answers without a code; the others with `NOT_FOUND`. */
const entitlementGate = (withCode: boolean): Gate<ContentCtx> => ({
  name: "entitlement",
  run: async (ctx) =>
    (await hasWorkspaceEntitlement(linkOf(ctx).workspace_id))
      ? null
      : denyJson(
          withCode
            ? { error: "Link not found", code: "NOT_FOUND" }
            : { error: "Link not found" },
          404,
        ),
});

const canDownloadGate: Gate<ContentCtx> = {
  name: "can_download",
  run: (ctx) =>
    linkOf(ctx).can_download
      ? null
      : denyJson({ error: "Downloads disabled" }, 403),
};

const accessCookieGate = (missingMessage: string): Gate<ContentCtx> => ({
  name: "access_cookie",
  run: (ctx) => {
    const value = ctx.req.cookies.get(ctx.accessCookieName)?.value;
    if (!value) return denyJson({ error: missingMessage }, 401);
    const valid = isLinkAccessCookieValid(value, {
      resourceType: ctx.resourceType,
      resourceId: ctx.resourceId,
      linkId: ctx.linkId,
      passwordHash: linkOf(ctx).password_hash,
    });
    return valid ? null : denyJson({ error: "Access expired" }, 401);
  },
});

type EmailRule = {
  /**
   * Which link settings require a verified email:
   * `viewer-policy` is `requiresVerifiedViewerEmail` (the file route);
   * `basic` is email verification, NDA, allow list or room rules (signed URL);
   * `basic-watermark` adds an email watermark (downloads).
   */
  requirement: "viewer-policy" | "basic" | "basic-watermark";
  /** Whether a passed `exp` on the cookie refuses (downloads, file). */
  checkExpiry: boolean;
  /**
   * The email the later gates use when no verified email is required: none
   * (file), or the cookie's (signed URL, downloads).
   */
  emailWhenOptional: "none" | "cookie";
  /** Room rules count only on a room-scoped request (single documents). */
  rulesOnRoomScopeOnly: boolean;
};

/**
 * Email verification and the allow and block lists, as one step in every
 * content route: the lists refuse only where a verified email is required.
 */
const verifiedEmailGate = (rule: EmailRule): Gate<ContentCtx> => ({
  name: "email_verification",
  run: async (ctx) => {
    const link = linkOf(ctx);
    ctx.emailPayload = readEmailCookiePayload(
      ctx.req,
      ctx.resourceType,
      ctx.resourceId,
      ctx.linkId,
    );
    const allowlist = await fetchLinkAllowlistStatus(
      ctx.supabase,
      ctx.linkId,
      ctx.emailPayload?.email ?? null,
    );
    ctx.allowlist = allowlist;
    ctx.restricted =
      (!rule.rulesOnRoomScopeOnly || Boolean(ctx.dataRoomId)) &&
      (await isLinkAlcActive(ctx.supabase, ctx.linkId));
    const required =
      rule.requirement === "viewer-policy"
        ? requiresVerifiedViewerEmail({
            emailVerification: link.email_verification,
            ndaGate: link.nda_gate,
            collectEmailForAnalytics: link.collect_email_for_analytics,
            dynamicWatermarkEmail:
              link.apply_watermark && link.dynamic_watermark_email,
            allowlistActive: allowlist.isActive || ctx.restricted,
          })
        : Boolean(
            link.email_verification ||
            link.nda_gate ||
            allowlist.isActive ||
            ctx.restricted ||
            (rule.requirement === "basic-watermark" &&
              link.apply_watermark &&
              link.dynamic_watermark_email),
          );
    ctx.verifiedEmail =
      rule.emailWhenOptional === "cookie"
        ? (allowlist.normalizedEmail ?? ctx.emailPayload?.email ?? null)
        : null;
    if (!required) return null;

    const payload = ctx.emailPayload;
    if (!payload || !payload.email) {
      return denyJson({ error: "Email verification required" }, 401);
    }
    if (
      rule.checkExpiry &&
      typeof payload.exp === "number" &&
      payload.exp < Date.now()
    ) {
      return denyJson({ error: "Email verification expired" }, 401);
    }
    if (allowlist.isActive && allowlist.emailBlocked === true) {
      return denyJson(
        { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
        403,
      );
    }
    if (
      !ctx.restricted &&
      allowlist.isActive &&
      allowlist.emailAllowed === false
    ) {
      return denyJson(
        { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
        403,
      );
    }
    ctx.verifiedEmail = allowlist.normalizedEmail ?? payload.email ?? null;
    return null;
  },
});

/**
 * NDA signature with a ready PDF. `file` also accepts the cookie's email when
 * no verified email was required; the others use the verified email.
 */
const ndaGate = (emailSource: "verified" | "verified-or-cookie") => ({
  name: "nda" as const,
  run: async (ctx: ContentCtx): Promise<PublicLinkAccessDenied | null> => {
    const link = linkOf(ctx);
    if (!link.nda_gate) return null;
    const email =
      emailSource === "verified-or-cookie"
        ? (ctx.verifiedEmail ?? ctx.emailPayload?.email ?? null)
        : ctx.verifiedEmail;
    if (!email) {
      return denyJson({ error: "Email verification required" }, 401);
    }
    const signature = await findNdaSignature(ctx.supabase, ctx.linkId, email);
    if (!signature) {
      return denyJson({ error: "NDA signature required" }, 403);
    }
    if (!signature.signed_pdf_path) {
      return denyJson(
        { error: "Signed NDA is being prepared", code: "NDA_PDF_PENDING" },
        403,
      );
    }
    return null;
  },
});

/** The link's room must exist and be enabled. Document links pass. */
const roomStatusGate: Gate<ContentCtx> = {
  name: "room_status",
  run: async (ctx) => {
    const link = linkOf(ctx);
    const dataRoomId = link.data_room_id ?? ctx.dataRoomId;
    if (!dataRoomId) return null;
    const status = await loadRoomStatus(
      ctx.supabase,
      dataRoomId,
      link.workspace_id,
    );
    if (!status.ok) {
      return denyJson(
        roomStatusBody(status.reason),
        roomStatusStatus(status.reason),
      );
    }
    ctx.room = status.room;
    return null;
  },
};

const documentLookupGate: Gate<ContentCtx> = {
  name: "resource",
  run: async (ctx) => {
    const { data } = await ctx.supabase
      .from("documents")
      .select(DOCUMENT_COLUMNS)
      .eq("id", ctx.documentId as string)
      .maybeSingle();
    if (!data) return denyJson({ error: "Document not found" }, 404);
    ctx.document = data;
    return null;
  },
};

/** The file route checks the workspace's bandwidth right after the lookup. */
const fileBandwidthGate: Gate<ContentCtx> = {
  name: "bandwidth",
  run: async (ctx) => {
    const document = ctx.document as PublicLinkDocumentRow;
    const evaluation = await evaluateWorkspaceBandwidthLimit(
      document.workspace_id ?? linkOf(ctx).workspace_id,
      0,
    );
    if (!evaluation.shouldBlock) return null;
    return denyResponse(
      new Response(
        JSON.stringify({
          error: "Bandwidth limit reached",
          code: "BANDWIDTH_LIMIT_REACHED",
        }),
        {
          status: 403,
          headers: {
            "Cache-Control": "private, no-store",
            "Content-Type": "application/json",
            "X-DocKosha-Error-Code": "BANDWIDTH_LIMIT_REACHED",
          },
        },
      ),
      { code: "BANDWIDTH_LIMIT_REACHED", error: "Bandwidth limit reached" },
    );
  },
};

/** `signed-url` never hands out a raw URL for a file that needs a watermark. */
const signedUrlWatermarkGate: Gate<ContentCtx> = {
  name: "watermark_requirement",
  run: (ctx) => {
    const document = ctx.document as PublicLinkDocumentRow;
    return linkOf(ctx).apply_watermark &&
      isWatermarkEligibleDocument({
        fileType: document.file_type,
        storagePath: document.storage_path,
      })
      ? denyJson(
          { error: "Watermarked exports must be requested via download APIs" },
          403,
        )
      : null;
  },
};

/** The document belongs to the link's workspace and, on a room link, its room. */
const documentInRoomGate: Gate<ContentCtx> = {
  name: "document_in_room",
  run: (ctx) => {
    if (ctx.document && documentBelongsToLink(linkOf(ctx), ctx.document)) {
      return null;
    }
    return ctx.dataRoomId
      ? denyJson({ error: "Document not part of data room" }, 403)
      : denyJson({ error: "Document not found" }, 404);
  },
};

/** Room rules need a verified email; the routes answer with this. */
const rulesEmailRequired = (): PublicLinkAccessDenied =>
  denyJson(
    { error: "Email verification required", code: "EMAIL_OTP_REQUIRED" },
    401,
  );

const alcDenied = (): PublicLinkAccessDenied =>
  denyJson({ error: "Access denied", code: "ALC_NOT_ALLOWED" }, 403);

/**
 * Loads the viewer's room rules: an email is needed, rules that cannot be
 * loaded answer 503 (never "allowed"), and rules that grant nothing refuse.
 */
const loadPermissionsStep = async (
  ctx: ContentCtx,
  unavailable: () => PublicLinkAccessDenied,
): Promise<PublicLinkAccessDenied | null> => {
  if (!ctx.restricted) {
    ctx.permissions = { restricted: false };
    return null;
  }
  if (!ctx.verifiedEmail) return rulesEmailRequired();
  const loaded = await loadRoomLinkPermissions(ctx.supabase, {
    restricted: true,
    linkId: ctx.linkId,
    workspaceId: linkOf(ctx).workspace_id,
    viewerEmail: ctx.verifiedEmail,
  });
  if (!loaded.ok) return unavailable();
  if (grantsNothing(loaded.permissions)) return alcDenied();
  ctx.permissions = loaded.permissions;
  return null;
};

/** One document through a room link: the nested-room rule. */
const documentPermissionsGate = (
  dialect: "file" | "json",
): Gate<ContentCtx> => ({
  name: "permissions",
  run: async (ctx) => {
    if (!ctx.restricted) {
      ctx.permissions = { restricted: false };
      return null;
    }
    const unavailable = (): PublicLinkAccessDenied =>
      dialect === "file"
        ? denyResponse(
            createPublicFileInfrastructureFailureResponse({
              requestId: ctx.requestId,
              operation: "alc_seed_lookup",
              reasonCode: "alc_seed_lookup_failed",
              status: 503,
              code: ACCESS_EVALUATION_UNAVAILABLE.code,
              message: ACCESS_EVALUATION_UNAVAILABLE.error,
            }),
            ACCESS_EVALUATION_UNAVAILABLE,
          )
        : denyJson({ ...ACCESS_EVALUATION_UNAVAILABLE }, 503);
    const denied = await loadPermissionsStep(ctx, unavailable);
    if (denied) return denied;

    const result = await isDocumentAllowedForRoomLink({
      supabase: ctx.supabase,
      dataRoomId: ctx.dataRoomId as string,
      document: ctx.document,
      permissions: ctx.permissions as RoomLinkPermissions,
      treeFailureMessage:
        dialect === "file"
          ? ACCESS_EVALUATION_UNAVAILABLE.error
          : ROOM_LIST_FAILED_MESSAGE,
    });
    if (result.allowed) return null;
    if (result.reason === "unavailable") {
      console.error(
        "[public-link-access] Folders for room rules did not load",
        {
          operation: ctx.operation,
          linkId: ctx.linkId,
          reason: result.error.reason,
        },
      );
      return dialect === "file"
        ? denyResponse(
            createPublicFileInfrastructureFailureResponse({
              requestId: ctx.requestId,
              operation: "alc_folder_lookup",
              reasonCode:
                result.error.reason === "too_many_rows"
                  ? "alc_folder_lookup_too_many_rows"
                  : "alc_folder_lookup_failed",
              status: result.failure.status,
              code: ACCESS_EVALUATION_UNAVAILABLE.code,
              message: result.failure.body.error,
            }),
            {
              code: ACCESS_EVALUATION_UNAVAILABLE.code,
              error: result.failure.body.error,
            },
          )
        : denyJson(result.failure.body, result.failure.status);
    }
    if (result.reason === "not_in_room") {
      return denyJson({ error: "Document not part of data room" }, 403);
    }
    return alcDenied();
  },
});

const ruleUnavailable = (): PublicLinkAccessDenied =>
  denyJson({ ...ACCESS_EVALUATION_UNAVAILABLE }, 503);

/** `download-merged`: the room's whole file list, then the rule per file. */
const mergedDocumentsGate: Gate<ContentCtx> = {
  name: "permissions",
  run: async (ctx) => {
    const dataRoomId = ctx.dataRoomId as string;
    // The room's whole file list: a merged PDF is never built from part of it.
    const roomDocuments = await loadWholeLists(
      fetchAllRows<RoomListDocument>((from, to) =>
        ctx.supabase
          .from("documents")
          .select(ROOM_LIST_DOCUMENT_COLUMNS)
          .eq("data_room_id", dataRoomId)
          .eq("workspace_id", linkOf(ctx).workspace_id)
          .order("id", { ascending: true })
          .range(from, to),
      ),
      ROOM_LIST_FAILED_MESSAGE,
    );
    if (!roomDocuments.ok) {
      console.error("[public-link-access] Room files did not load in full", {
        operation: ctx.operation,
        linkId: ctx.linkId,
        reason: roomDocuments.error.reason,
      });
      return denyJson(roomDocuments.failure.body, roomDocuments.failure.status);
    }
    let documents = roomDocuments.lists
      .filter((d) => d.id && d.storage_path)
      .sort((a, b) => (a.title || "").localeCompare(b.title || ""));

    const denied = await loadPermissionsStep(ctx, ruleUnavailable);
    if (denied) return denied;
    const permissions = ctx.permissions as RoomLinkPermissions;
    if (permissions.restricted) {
      // Folder rules are judged on the room's whole folder tree.
      const folders = await loadWholeLists(
        fetchAllRows<{ id: string; parent_folder_id: string | null }>(
          (from, to) =>
            ctx.supabase
              .from("folders")
              .select("id, parent_folder_id")
              .eq("data_room_id", dataRoomId)
              .order("id", { ascending: true })
              .range(from, to),
        ),
        ROOM_LIST_FAILED_MESSAGE,
      );
      if (!folders.ok) {
        console.error("[public-link-access] Folders did not load in full", {
          operation: ctx.operation,
          linkId: ctx.linkId,
          reason: folders.error.reason,
        });
        return denyJson(folders.failure.body, folders.failure.status);
      }
      documents = filterRoomLinkContent({
        permissions,
        folders: folders.lists,
        documents,
      }).documents;
    }
    ctx.documents = documents;
    return null;
  },
};

/** `download-zip`: the room's whole folder and file lists, then the rule. */
const zipListsGate: Gate<ContentCtx> = {
  name: "permissions",
  run: async (ctx) => {
    const dataRoomId = ctx.dataRoomId as string;
    // A ZIP is never built from part of a list.
    // Past 20,000 files the route answers "too many files", not an error.
    const roomLists = await loadWholeLists(
      Promise.all([
        fetchAllRows<RoomListFolder>(
          (from, to) =>
            ctx.supabase
              .from("folders")
              .select("id, name, parent_folder_id")
              .eq("data_room_id", dataRoomId)
              .order("id", { ascending: true })
              .range(from, to),
          { maxRows: ROOM_LIST_MAX_ROWS },
        ),
        fetchAllRows<RoomListDocument>(
          (from, to) =>
            ctx.supabase
              .from("documents")
              .select(ROOM_LIST_DOCUMENT_COLUMNS)
              .eq("data_room_id", dataRoomId)
              .eq("workspace_id", linkOf(ctx).workspace_id)
              .order("id", { ascending: true })
              .range(from, to),
          { maxRows: ROOM_LIST_MAX_ROWS },
        ),
      ]),
      ROOM_LIST_FAILED_MESSAGE,
    );
    if (!roomLists.ok) {
      console.error("[public-link-access] Room list did not load in full", {
        operation: ctx.operation,
        linkId: ctx.linkId,
        reason: roomLists.error.reason,
      });
      return denyJson(roomLists.failure.body, roomLists.failure.status);
    }
    const [folders, documents] = roomLists.lists;

    const denied = await loadPermissionsStep(ctx, ruleUnavailable);
    if (denied) return denied;
    const filtered = filterRoomLinkContent({
      permissions: ctx.permissions as RoomLinkPermissions,
      folders,
      documents,
    });
    ctx.folders = filtered.folders;
    ctx.documents = filtered.documents;
    return null;
  },
};

/** `room-zip.*`: the rules only; the job applies them file by file. */
const roomZipPermissionsGate: Gate<ContentCtx> = {
  name: "permissions",
  run: (ctx) => loadPermissionsStep(ctx, ruleUnavailable),
};

// --- Gate lists --------------------------------------------------------------

const DOWNLOAD_EMAIL_RULE: EmailRule = {
  requirement: "basic-watermark",
  checkExpiry: true,
  emailWhenOptional: "cookie",
  rulesOnRoomScopeOnly: true,
};

const ROOM_DOWNLOAD_EMAIL_RULE: EmailRule = {
  ...DOWNLOAD_EMAIL_RULE,
  rulesOnRoomScopeOnly: false,
};

export const CONTENT_GATES: Record<
  ContentOperation,
  readonly Gate<ContentCtx>[]
> = {
  file: [
    linkGate,
    availabilityGate,
    entitlementGate(false),
    accessCookieGate("Access required"),
    verifiedEmailGate({
      requirement: "viewer-policy",
      checkExpiry: true,
      emailWhenOptional: "none",
      rulesOnRoomScopeOnly: true,
    }),
    ndaGate("verified-or-cookie"),
    roomStatusGate,
    documentLookupGate,
    fileBandwidthGate,
    documentInRoomGate,
    documentPermissionsGate("file"),
  ],
  "signed-url": [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate({
      requirement: "basic",
      checkExpiry: false,
      emailWhenOptional: "cookie",
      rulesOnRoomScopeOnly: true,
    }),
    ndaGate("verified"),
    roomStatusGate,
    documentLookupGate,
    signedUrlWatermarkGate,
    documentInRoomGate,
    documentPermissionsGate("json"),
  ],
  download: [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate(DOWNLOAD_EMAIL_RULE),
    ndaGate("verified"),
    roomStatusGate,
    documentLookupGate,
    documentInRoomGate,
    documentPermissionsGate("json"),
  ],
  // The NDA step sits where `download` has it: a signature with a ready PDF
  // for this link and the verified email, checked on every request rather
  // than trusted from the access cookie.
  "download-merged": [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate(ROOM_DOWNLOAD_EMAIL_RULE),
    ndaGate("verified"),
    roomStatusGate,
    mergedDocumentsGate,
  ],
  "download-zip": [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate(ROOM_DOWNLOAD_EMAIL_RULE),
    ndaGate("verified"),
    roomStatusGate,
    zipListsGate,
  ],
  // The background ZIP has the same NDA step as the direct downloads.
  // Request, status and file each repeat the whole list.
  "room-zip.request": [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate(ROOM_DOWNLOAD_EMAIL_RULE),
    ndaGate("verified"),
    roomStatusGate,
    roomZipPermissionsGate,
  ],
  "room-zip.status": [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate(ROOM_DOWNLOAD_EMAIL_RULE),
    ndaGate("verified"),
    roomStatusGate,
    roomZipPermissionsGate,
  ],
  "room-zip.file": [
    linkGate,
    availabilityGate,
    entitlementGate(true),
    canDownloadGate,
    accessCookieGate("Access confirmation required"),
    verifiedEmailGate(ROOM_DOWNLOAD_EMAIL_RULE),
    ndaGate("verified"),
    roomStatusGate,
    roomZipPermissionsGate,
  ],
};

// --- Watermark ---------------------------------------------------------------
// The overlay route checks the cookie before it loads the link, answers
// `{ apply: false }` where there is nothing to draw, and judges room rules
// only on a room link.

const applyFalse = (): PublicLinkAccessDenied =>
  denyJson({ apply: false }, 200);

const watermarkGates: readonly Gate<ContentCtx>[] = [
  {
    name: "access_cookie",
    run: (ctx) =>
      ctx.req.cookies.get(ctx.accessCookieName)?.value
        ? null
        : denyJson({ error: "Access confirmation required" }, 401),
  },
  {
    name: "link",
    run: async (ctx) => {
      const { data, error } = await ctx.supabase
        .from("links")
        .select("*")
        .eq("id", ctx.linkId)
        .eq(ctx.resourceColumn, ctx.resourceId)
        .maybeSingle();
      ctx.link = error ? null : (data ?? null);
      return null;
    },
  },
  {
    name: "access_cookie",
    run: (ctx) =>
      isLinkAccessCookieValid(
        ctx.req.cookies.get(ctx.accessCookieName)?.value,
        {
          resourceType: ctx.resourceType,
          resourceId: ctx.resourceId,
          linkId: ctx.linkId,
          passwordHash: ctx.link?.password_hash ?? null,
        },
      )
        ? null
        : denyJson({ error: "Access expired" }, 401),
  },
  { name: "link", run: (ctx) => (ctx.link ? null : applyFalse()) },
  availabilityGate,
  {
    name: "entitlement",
    run: async (ctx) =>
      (await hasWorkspaceEntitlement(linkOf(ctx).workspace_id))
        ? null
        : applyFalse(),
  },
  roomStatusGate,
  {
    name: "watermark_requirement",
    run: (ctx) => (linkOf(ctx).apply_watermark ? null : applyFalse()),
  },
  {
    name: "document_in_room",
    run: async (ctx) => {
      const { data } = await ctx.supabase
        .from("documents")
        .select(DOCUMENT_COLUMNS)
        .eq("id", ctx.documentId as string)
        .maybeSingle();
      ctx.document = data;
      return documentInRoomGate.run(ctx);
    },
  },
  {
    name: "permissions",
    run: async (ctx) => {
      if (!ctx.dataRoomId) return null;
      ctx.restricted = await isLinkAlcActive(ctx.supabase, ctx.linkId);
      if (!ctx.restricted) return null;
      const payload = readEmailCookiePayload(
        ctx.req,
        ctx.resourceType,
        ctx.resourceId,
        ctx.linkId,
      );
      if (!payload?.email) return rulesEmailRequired();
      const expirationMs =
        typeof payload.exp === "number"
          ? payload.exp < 1_000_000_000_000
            ? payload.exp * 1000
            : payload.exp
          : null;
      if (expirationMs !== null && expirationMs < Date.now()) {
        return denyJson(
          { error: "Email verification expired", code: "EMAIL_OTP_REQUIRED" },
          401,
        );
      }
      const allowlist = await fetchLinkAllowlistStatus(
        ctx.supabase,
        ctx.linkId,
        payload.email,
      );
      if (allowlist.isActive && allowlist.emailBlocked === true) {
        return denyJson(
          { error: "Email not allowed", code: "EMAIL_NOT_ALLOWED" },
          403,
        );
      }
      ctx.verifiedEmail = allowlist.normalizedEmail ?? payload.email;
      return documentPermissionsGate("json").run(ctx);
    },
  },
];

// --- Entry points ------------------------------------------------------------

type ContentInput = {
  req: NextRequest;
  supabase: ServiceClient;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  requestId?: string;
};

export const decideDocumentContent = async (
  operation: DocumentContentOperation,
  input: ContentInput & { documentId: string },
) => {
  const ctx = createContext({ operation, ...input });
  const denied = await runGates(ctx, CONTENT_GATES[operation]);
  if (denied) return denied;
  return {
    allowed: true as const,
    operation,
    link: linkOf(ctx),
    viewer: viewerOf(ctx),
    document: ctx.document as PublicLinkDocumentRow,
    room: ctx.room,
  };
};

export const decideMergedDownload = async (
  input: ContentInput & { dataRoomId: string },
) => {
  const ctx = createContext({ operation: "download-merged", ...input });
  const denied = await runGates(ctx, CONTENT_GATES["download-merged"]);
  if (denied) return denied;
  return {
    allowed: true as const,
    operation: "download-merged" as const,
    link: linkOf(ctx),
    viewer: viewerOf(ctx),
    room: ctx.room as PublicLinkRoomRow,
    documents: ctx.documents,
  };
};

export const decideZipDownload = async (
  input: ContentInput & { dataRoomId: string },
) => {
  const ctx = createContext({ operation: "download-zip", ...input });
  const denied = await runGates(ctx, CONTENT_GATES["download-zip"]);
  if (denied) return denied;
  return {
    allowed: true as const,
    operation: "download-zip" as const,
    link: linkOf(ctx),
    viewer: viewerOf(ctx),
    room: ctx.room as PublicLinkRoomRow,
    folders: ctx.folders,
    documents: ctx.documents,
  };
};

export const decideRoomZip = async <Op extends RoomZipOperation>(
  operation: Op,
  input: ContentInput & { dataRoomId: string },
) => {
  const ctx = createContext({ operation, ...input });
  const denied = await runGates(ctx, CONTENT_GATES[operation]);
  if (denied) return denied;
  return {
    allowed: true as const,
    operation,
    link: linkOf(ctx),
    viewer: viewerOf(ctx),
    room: ctx.room as PublicLinkRoomRow,
    permissions: ctx.permissions as RoomLinkPermissions,
  };
};

export const decideWatermark = async (
  input: ContentInput & { documentId: string },
) => {
  const ctx = createContext({ operation: "watermark", ...input });
  const denied = await runGates(ctx, watermarkGates);
  if (denied) return denied;
  return {
    allowed: true as const,
    operation: "watermark" as const,
    link: linkOf(ctx),
    viewer: viewerOf(ctx),
    document: ctx.document
      ? {
          id: ctx.document.id,
          data_room_id: ctx.document.data_room_id,
          folder_id: ctx.document.folder_id,
        }
      : null,
    room: ctx.room,
  };
};

export const WATERMARK_GATES = watermarkGates;
