import "server-only";

import type {
  ExtensionActor,
  ExtensionHookPayloads,
  ExtensionLink,
  ExtensionViewerLanguageOverride,
  ServicePage,
} from "@dockosha/extension-api";
import type { SupabaseClient } from "@supabase/supabase-js";
import bcrypt from "bcryptjs";
import { z } from "zod";
import type { CommentsVisibility } from "@/lib/commentsVisibility";
import { createShortCode } from "@/lib/publicLinkPaths";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  LINK_PASSWORD_BCRYPT_COST,
  LinkUpdateSchema,
  classifyLinkGateChange,
  deriveLinkWatermarkColumns,
  linkUpdateDirectColumns,
  linkUpdateTouchesEmailPolicy,
  normalizeLinkCreateSettings,
  normalizeLinkCustomSlug,
  resolveUpdatedEmailVerification,
  type LinkCreateSettingsInput,
  type LinkGateState,
  type LinkUpdateInput,
  type LinkWeakeningReason,
} from "@/modules/public-links/linkSettings";
import { PUBLIC_LANGUAGE_VALUES } from "@/modules/public-links/types";
import {
  callerAuditActor,
  callerAuditActorJson,
  parseServiceCaller,
  serviceFailure,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import type { Json } from "@/types/generated/supabase";

// Server-side link management for an explicit caller (Pre-AI, item 3).
//
// The app keeps its browser path (src/hooks/useLinks.ts). This service is for
// callers without a session (an API key, a delegated grant) and for any
// server code that holds a `ServiceCaller`. Both paths turn settings into
// columns with src/modules/public-links/linkSettings.ts, so the same input
// stores the same row.
//
// Every write goes through one security-definer, service-role SQL function in
// supabase/migrations/20261222100300_link_services.sql that checks the
// caller's user with the item 1 rights helpers and sets the audit actor in
// the same transaction. Reads come from `service_list_links`, which never
// returns the password hash or the NDA snapshot: a link carries
// `hasPassword` instead.
//
// A change that makes a link easier to open (see `classifyLinkGateChange`)
// needs `caller.capabilities.canWeakenGates`; without it the update answers
// 403 `WEAKENING_NOT_ALLOWED` and nothing is written. Disabling sets
// `revoked_at` (and turns `open_once` off, so a spent open-once link cannot
// come back); every viewer route then refuses the link, and no update can
// re-enable it.
//
// Nothing is sent to add-ons here. `disableLink` returns the `link.disabled`
// event for the caller to fire (item 6 wires the host hooks).

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A link as the service returns it: never a hash, an NDA text or a secret. */
export type ServiceLink = ExtensionLink & {
  /** When an open-once link was opened; it then serves only that browser. */
  openOnceUsedAt: string | null;
  showQas: boolean;
  curatedQas: Array<{ question: string; answer: string }>;
  showFeedback: boolean;
  commentsEnabled: boolean;
  commentsVisibility: CommentsVisibility;
};

export type LinkDisabledEvent = {
  point: "link.disabled";
  payload: ExtensionHookPayloads["link.disabled"];
};

export type LinkServiceErrorCode =
  | "INVALID_CALLER"
  | "INVALID_INPUT"
  | "INVALID_CURSOR"
  | "INVALID_ACTOR"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "WEAKENING_NOT_ALLOWED"
  | "DOCUMENT_DELETING"
  | "NDA_TEMPLATE_REQUIRED"
  | "NDA_TEMPLATE_NOT_FOUND"
  | "NDA_TEMPLATE_ARCHIVED"
  | "NDA_TEMPLATE_PINNED"
  | "WATERMARK_NOT_FOUND"
  | "CUSTOM_SLUG_TAKEN"
  | "LINK_DISABLED"
  | "LINK_CHANGED"
  | "CONFLICT"
  | "SERVER_ERROR";

const STATUS_BY_CODE: Record<LinkServiceErrorCode, number> = {
  INVALID_CALLER: 400,
  INVALID_INPUT: 400,
  INVALID_CURSOR: 400,
  INVALID_ACTOR: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  WEAKENING_NOT_ALLOWED: 403,
  DOCUMENT_DELETING: 409,
  NDA_TEMPLATE_REQUIRED: 400,
  NDA_TEMPLATE_NOT_FOUND: 400,
  NDA_TEMPLATE_ARCHIVED: 400,
  NDA_TEMPLATE_PINNED: 400,
  WATERMARK_NOT_FOUND: 400,
  CUSTOM_SLUG_TAKEN: 409,
  LINK_DISABLED: 409,
  LINK_CHANGED: 409,
  CONFLICT: 409,
  SERVER_ERROR: 500,
};

const isKnownCode = (code: string): code is LinkServiceErrorCode =>
  Object.prototype.hasOwnProperty.call(STATUS_BY_CODE, code);

const linkFailure = (code: LinkServiceErrorCode, message: string) =>
  serviceFailure(STATUS_BY_CODE[code], code, message);

export type LinkServiceResult<Value extends object> = ServiceResult<
  Value,
  LinkServiceErrorCode
>;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const uuidSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("document"), documentId: uuidSchema }).strict(),
  z
    .object({
      kind: z.literal("data_room"),
      dataRoomId: uuidSchema,
      // Links to one folder are not offered: the viewer opens the room.
      folderId: z.null().optional(),
    })
    .strict(),
]);

const dynamicWatermarkSchema = z
  .object({
    email: z.boolean().optional(),
    ip: z.boolean().optional(),
    datetime: z.boolean().optional(),
    // Derived from the three parts, as in the app; a value here is ignored.
    variables: z.boolean().optional(),
  })
  .strict();

// The detailed rules (lengths, formats) are LinkSettingsSchema's and
// LinkUpdateSchema's in linkSettings.ts; this only shapes the input.
const settingsShape = {
  name: z.string().optional(),
  password: z.string().nullable().optional(),
  emailVerification: z.boolean().optional(),
  ndaGate: z.boolean().optional(),
  ndaTemplateId: uuidSchema.nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  openOnce: z.boolean().optional(),
  canDownload: z.boolean().optional(),
  applyWatermark: z.boolean().optional(),
  watermarkId: uuidSchema.nullable().optional(),
  dynamicWatermark: dynamicWatermarkSchema.optional(),
  screenshotProtection: z.boolean().optional(),
  collectEmailForAnalytics: z.boolean().optional(),
  emailNotify: z.boolean().optional(),
  customSlug: z.string().nullable().optional(),
  language: z.enum(PUBLIC_LANGUAGE_VALUES).nullable().optional(),
  showQas: z.boolean().optional(),
  curatedQas: z
    .array(z.object({ question: z.string(), answer: z.string() }).strict())
    .optional(),
  showFeedback: z.boolean().optional(),
  commentsEnabled: z.boolean().optional(),
  commentsVisibility: z.enum(["shared", "private"]).optional(),
};

export const linkCreateInputSchema = z
  .object({ ...settingsShape, target: targetSchema, name: z.string() })
  .strict();

export const linkUpdateInputSchema = z
  .object({ ...settingsShape, linkId: uuidSchema })
  .strict();

export const linkIdInputSchema = z.object({ linkId: uuidSchema }).strict();

export const LINK_LIST_DEFAULT_LIMIT = 50;
export const LINK_LIST_MAX_LIMIT = 200;

export const linkListInputSchema = z
  .object({
    limit: z.number().int().min(1).max(LINK_LIST_MAX_LIMIT).optional(),
    cursor: z.string().min(1).max(512).nullable().optional(),
    target: targetSchema.optional(),
  })
  .strict();

export type LinkCreateInput = z.input<typeof linkCreateInputSchema>;
export type LinkUpdateServiceInput = z.input<typeof linkUpdateInputSchema>;
export type LinkListInput = z.input<typeof linkListInputSchema>;

type ParsedSettings = Partial<
  Omit<z.output<typeof linkCreateInputSchema>, "target">
>;

/** The service's camelCase settings as the app's column-named settings. */
const toColumnSettings = (input: ParsedSettings) => {
  const settings: Record<string, unknown> = {
    name: input.name,
    password: input.password,
    email_notify: input.emailNotify,
    expires_at: input.expiresAt,
    can_download: input.canDownload,
    email_verification: input.emailVerification,
    screenshot_protection: input.screenshotProtection,
    apply_watermark: input.applyWatermark,
    watermark_id: input.watermarkId,
    dynamic_watermark_email: input.dynamicWatermark?.email,
    dynamic_watermark_ip: input.dynamicWatermark?.ip,
    dynamic_watermark_datetime: input.dynamicWatermark?.datetime,
    nda_gate: input.ndaGate,
    show_qas: input.showQas,
    curated_qas: input.curatedQas,
    show_feedback: input.showFeedback,
    comments_enabled: input.commentsEnabled,
    comments_visibility: input.commentsVisibility,
    collect_email_for_analytics: input.collectEmailForAnalytics,
    public_language_override: input.language,
    custom_slug: input.customSlug,
  };
  for (const key of Object.keys(settings)) {
    if (settings[key] === undefined) delete settings[key];
  }
  return settings;
};

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

/**
 * The functions from `20261222100300_link_services.sql`, newer than the
 * generated types, called through this narrow schema. Answers are validated.
 */
type LinkServiceDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      service_list_links: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_link_id: string | null;
          p_document_id: string | null;
          p_data_room_id: string | null;
          p_after_created_at: string | null;
          p_after_id: string | null;
          p_limit: number;
        };
        Returns: Json;
      };
      service_create_link: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_actor: Json;
          p_link: Json;
        };
        Returns: Json;
      };
      service_update_link: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_actor: Json;
          p_link_id: string;
          p_expected_gates: Json;
          p_changes: Json;
        };
        Returns: Json;
      };
      service_disable_link: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_actor: Json;
          p_link_id: string;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const linkServiceClient = (): SupabaseClient<LinkServiceDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<LinkServiceDatabase>;

/** `link_service_view(link)`: a links row without its secrets. */
const linkViewSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  document_id: z.string().nullable(),
  data_room_id: z.string().nullable(),
  folder_id: z.string().nullable(),
  name: z.string(),
  short_code: z.string(),
  custom_slug: z.string().nullable(),
  access: z.string(),
  has_password: z.boolean(),
  email_verification: z.boolean(),
  nda_gate: z.boolean(),
  nda_template_id: z.string().nullable(),
  expires_at: z.string().nullable(),
  open_once: z.boolean(),
  revoked_at: z.string().nullable(),
  can_download: z.boolean(),
  apply_watermark: z.boolean(),
  watermark_id: z.string().nullable(),
  dynamic_watermark_variables: z.boolean(),
  dynamic_watermark_email: z.boolean(),
  dynamic_watermark_ip: z.boolean(),
  dynamic_watermark_datetime: z.boolean(),
  screenshot_protection: z.boolean(),
  collect_email_for_analytics: z.boolean(),
  email_notify: z.boolean(),
  public_language_override: z.string().nullable(),
  show_qas: z.boolean(),
  curated_qas: z.unknown(),
  show_feedback: z.boolean(),
  comments_enabled: z.boolean(),
  comments_visibility: z.string().nullable().optional(),
  created_by: z.string(),
  created_at: z.string(),
  // Compared again by service_update_link; never returned to callers.
  gate_state: z.record(z.string(), z.unknown()),
});

type LinkView = z.infer<typeof linkViewSchema>;

const failureAnswerSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
});

const writeAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    changed: z.boolean().optional(),
    link: linkViewSchema,
  }),
  failureAnswerSchema,
]);

const curatedQaSchema = z.array(
  z.object({ question: z.string(), answer: z.string() }),
);

const toLanguage = (value: string | null): ExtensionViewerLanguageOverride =>
  value !== null &&
  (PUBLIC_LANGUAGE_VALUES as readonly string[]).includes(value)
    ? (value as ExtensionViewerLanguageOverride)
    : null;

/** A disabled link: revoked and not open-once (see the migration). */
const isDisabledView = (view: LinkView): boolean =>
  view.revoked_at !== null && !view.open_once;

/** Maps a stored row to the service's link. Never copies a secret. */
export const toServiceLink = (view: LinkView): ServiceLink => {
  const disabled = isDisabledView(view);
  const curated = curatedQaSchema.safeParse(view.curated_qas);
  return {
    id: view.id,
    workspaceId: view.workspace_id,
    name: view.name,
    target: view.data_room_id
      ? {
          kind: "data_room",
          dataRoomId: view.data_room_id,
          folderId: view.folder_id,
        }
      : { kind: "document", documentId: view.document_id ?? "" },
    shortCode: view.short_code,
    customSlug: view.custom_slug,
    access: view.access === "protected" ? "protected" : "public",
    hasPassword: view.has_password,
    emailVerification: view.email_verification,
    ndaGate: view.nda_gate,
    ndaTemplateId: view.nda_template_id,
    expiresAt: view.expires_at,
    openOnce: view.open_once,
    openOnceUsedAt:
      view.open_once && view.revoked_at !== null ? view.revoked_at : null,
    canDownload: view.can_download,
    applyWatermark: view.apply_watermark,
    watermarkId: view.watermark_id,
    dynamicWatermark: {
      email: view.dynamic_watermark_email,
      ip: view.dynamic_watermark_ip,
      datetime: view.dynamic_watermark_datetime,
      variables: view.dynamic_watermark_variables,
    },
    screenshotProtection: view.screenshot_protection,
    collectEmailForAnalytics: view.collect_email_for_analytics,
    emailNotify: view.email_notify,
    language: toLanguage(view.public_language_override),
    disabled,
    disabledAt: disabled ? view.revoked_at : null,
    createdBy: view.created_by,
    createdAt: view.created_at,
    showQas: view.show_qas,
    curatedQas: curated.success ? curated.data : [],
    showFeedback: view.show_feedback,
    commentsEnabled: view.comments_enabled,
    commentsVisibility:
      view.comments_visibility === "private" ? "private" : "shared",
  };
};

const gateStateOf = (view: {
  has_password: boolean;
  email_verification: boolean;
  nda_gate: boolean;
  collect_email_for_analytics: boolean;
  expires_at: string | null;
  open_once: boolean;
  can_download: boolean;
  apply_watermark: boolean;
  dynamic_watermark_email: boolean;
  dynamic_watermark_ip: boolean;
  dynamic_watermark_datetime: boolean;
  screenshot_protection: boolean;
}): LinkGateState => ({
  hasPassword: view.has_password,
  emailVerification: view.email_verification,
  ndaGate: view.nda_gate,
  collectEmailForAnalytics: view.collect_email_for_analytics,
  expiresAt: view.expires_at,
  openOnce: view.open_once,
  canDownload: view.can_download,
  applyWatermark: view.apply_watermark,
  dynamicWatermarkEmail: view.dynamic_watermark_email,
  dynamicWatermarkIp: view.dynamic_watermark_ip,
  dynamicWatermarkDatetime: view.dynamic_watermark_datetime,
  screenshotProtection: view.screenshot_protection,
});

const WEAKENING_WORDS: Record<LinkWeakeningReason, string> = {
  password_removed: "remove the password",
  password_replaced: "replace the password",
  email_verification_removed: "remove the email check",
  verified_email_no_longer_required: "stop asking for a verified email",
  nda_removed: "remove the NDA",
  expiry_removed: "remove the expiry",
  expiry_extended: "extend the expiry",
  open_once_removed: "allow more than one opening",
  download_allowed: "allow downloads",
  watermark_removed: "remove the watermark",
  dynamic_watermark_removed: "remove viewer details from the watermark",
  screenshot_protection_removed: "remove screenshot protection",
};

/** The refusal for a weakening change by a caller without the capability. */
export const weakeningNotAllowed = (reasons: readonly LinkWeakeningReason[]) =>
  linkFailure(
    "WEAKENING_NOT_ALLOWED",
    `This change would make the link easier to open (${reasons
      .map((reason) => WEAKENING_WORDS[reason])
      .join(", ")}). It needs permission to weaken link gates.`,
  );

const mapFailureAnswer = (
  answer: z.infer<typeof failureAnswerSchema>,
): ReturnType<typeof linkFailure> =>
  isKnownCode(answer.code)
    ? linkFailure(answer.code, answer.message)
    : linkFailure("SERVER_ERROR", "Unable to save the link");

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------

// A database timestamp: digits, separators and an offset only.
const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

const cursorSchema = z.object({
  c: z.string().regex(TIMESTAMP),
  i: z.string().regex(UUID_PATTERN),
});

type LinkCursor = { createdAt: string; id: string };

export const encodeLinkCursor = (position: LinkCursor): string =>
  Buffer.from(
    JSON.stringify({ c: position.createdAt, i: position.id }),
    "utf8",
  ).toString("base64url");

export const decodeLinkCursor = (cursor: string): LinkCursor | null => {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    return parsed.success
      ? { createdAt: parsed.data.c, id: parsed.data.i.toLowerCase() }
      : null;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type ReadRowsResult =
  | { ok: true; rows: LinkView[] }
  | { ok: false; failure: ReturnType<typeof linkFailure> };

const readLinkRows = async (
  caller: ServiceCaller,
  filter: {
    linkId?: string;
    documentId?: string;
    dataRoomId?: string;
    after?: LinkCursor | null;
    limit: number;
  },
): Promise<ReadRowsResult> => {
  try {
    const { data, error } = await linkServiceClient().rpc(
      "service_list_links",
      {
        p_user_id: caller.userId,
        p_workspace_id: caller.workspaceId,
        p_link_id: filter.linkId ?? null,
        p_document_id: filter.documentId ?? null,
        p_data_room_id: filter.dataRoomId ?? null,
        p_after_created_at: filter.after?.createdAt ?? null,
        p_after_id: filter.after?.id ?? null,
        p_limit: filter.limit,
      },
    );
    if (error) {
      console.error("[link-service] read failed", {
        workspaceId: caller.workspaceId,
        error,
      });
      return {
        ok: false,
        failure: linkFailure("SERVER_ERROR", "Unable to read links"),
      };
    }
    const rows = z.array(linkViewSchema).safeParse(data ?? []);
    if (!rows.success) {
      console.error("[link-service] unexpected read answer", {
        workspaceId: caller.workspaceId,
        issues: rows.error.issues,
      });
      return {
        ok: false,
        failure: linkFailure("SERVER_ERROR", "Unable to read links"),
      };
    }
    return { ok: true, rows: rows.data };
  } catch (error) {
    console.error("[link-service] read failed", {
      workspaceId: caller.workspaceId,
      error,
    });
    return {
      ok: false,
      failure: linkFailure("SERVER_ERROR", "Unable to read links"),
    };
  }
};

const readOneLink = async (
  caller: ServiceCaller,
  linkId: string,
): Promise<
  | { ok: true; view: LinkView | null }
  | { ok: false; failure: ReturnType<typeof linkFailure> }
> => {
  const result = await readLinkRows(caller, { linkId, limit: 1 });
  if (!result.ok) return result;
  return { ok: true, view: result.rows[0] ?? null };
};

/**
 * Links the caller's user may read, oldest first by `(createdAt, id)`.
 * `target` limits the list to one document's or one room's own links.
 */
export const listLinks = async (
  callerInput: ServiceCaller,
  input: unknown,
): Promise<LinkServiceResult<{ page: ServicePage<ServiceLink> }>> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;

  const parsed = linkListInputSchema.safeParse(input ?? {});
  if (!parsed.success) return serviceInvalidInput("Invalid list request");
  const limit = parsed.data.limit ?? LINK_LIST_DEFAULT_LIMIT;
  const after = parsed.data.cursor
    ? decodeLinkCursor(parsed.data.cursor)
    : null;
  if (parsed.data.cursor && !after) {
    return linkFailure("INVALID_CURSOR", "Invalid cursor");
  }
  const target = parsed.data.target;

  const result = await readLinkRows(caller, {
    documentId: target?.kind === "document" ? target.documentId : undefined,
    dataRoomId: target?.kind === "data_room" ? target.dataRoomId : undefined,
    after,
    limit: limit + 1,
  });
  if (!result.ok) return result.failure;

  const rows = result.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  return serviceOk({
    page: {
      items: rows.map(toServiceLink),
      nextCursor:
        result.rows.length > limit && last
          ? encodeLinkCursor({ createdAt: last.created_at, id: last.id })
          : null,
    },
  });
};

/** One link. A link the caller's user may not read is "not found". */
export const getLink = async (
  callerInput: ServiceCaller,
  input: unknown,
): Promise<LinkServiceResult<{ link: ServiceLink }>> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const parsed = linkIdInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("Invalid link id");

  const result = await readOneLink(callerResult.caller, parsed.data.linkId);
  if (!result.ok) return result.failure;
  if (!result.view) return serviceNotFound("Link not found");
  return serviceOk({ link: toServiceLink(result.view) });
};

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

const MAX_SHORT_CODE_ATTEMPTS = 5;

/**
 * Creates a link with the app's rules (see `normalizeLinkCreateSettings`).
 * The password is hashed here with the app's bcrypt cost. The caller's user
 * needs the right to share the target. Creating a link never weakens a gate,
 * so it needs no capability.
 */
export const createLink = async (
  callerInput: ServiceCaller,
  input: unknown,
): Promise<LinkServiceResult<{ link: ServiceLink }>> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;

  const parsed = linkCreateInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("Invalid link settings");
  const { target, ...settingsInput } = parsed.data;

  const settings = {
    ...toColumnSettings(settingsInput),
    ...(target.kind === "document"
      ? { document_id: target.documentId }
      : { data_room_id: target.dataRoomId }),
    nda_template_id: settingsInput.ndaTemplateId,
  } as LinkCreateSettingsInput;
  const normalized = normalizeLinkCreateSettings(settings);
  if (!normalized.ok) {
    return normalized.reason === "nda_template_required"
      ? linkFailure("NDA_TEMPLATE_REQUIRED", normalized.message)
      : serviceInvalidInput(normalized.message);
  }

  let passwordHash: string | null = null;
  try {
    passwordHash = normalized.value.password
      ? await bcrypt.hash(normalized.value.password, LINK_PASSWORD_BCRYPT_COST)
      : null;
  } catch (error) {
    console.error("[link-service] password hashing failed", { error });
    return serviceServerError("Unable to create the link");
  }

  const actor = callerAuditActorJson(caller);
  for (let attempt = 0; attempt < MAX_SHORT_CODE_ATTEMPTS; attempt += 1) {
    try {
      const { data, error } = await linkServiceClient().rpc(
        "service_create_link",
        {
          p_user_id: caller.userId,
          p_workspace_id: caller.workspaceId,
          p_actor: actor,
          p_link: {
            ...normalized.value.columns,
            open_once: settingsInput.openOnce ?? false,
            short_code: createShortCode(),
            password_hash: passwordHash,
          } as Json,
        },
      );
      if (error) {
        console.error("[link-service] create failed", {
          workspaceId: caller.workspaceId,
          error,
        });
        return serviceServerError("Unable to create the link");
      }
      const answer = writeAnswerSchema.safeParse(data);
      if (!answer.success) {
        console.error("[link-service] unexpected create answer", {
          workspaceId: caller.workspaceId,
          issues: answer.error.issues,
        });
        return serviceServerError("Unable to create the link");
      }
      if (answer.data.ok) {
        return serviceOk({ link: toServiceLink(answer.data.link) });
      }
      if (answer.data.code === "SHORT_CODE_TAKEN") continue;
      return mapFailureAnswer(answer.data);
    } catch (error) {
      console.error("[link-service] create failed", {
        workspaceId: caller.workspaceId,
        error,
      });
      return serviceServerError("Unable to create the link");
    }
  }
  return serviceServerError("Unable to generate a unique short URL");
};

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

const WATERMARK_UPDATE_KEYS = [
  "apply_watermark",
  "watermark_id",
  "dynamic_watermark_variables",
  "dynamic_watermark_email",
  "dynamic_watermark_ip",
  "dynamic_watermark_datetime",
] as const satisfies ReadonlyArray<keyof LinkUpdateInput>;

/**
 * Changes only the settings given. A change that makes the link easier to
 * open needs `caller.capabilities.canWeakenGates` (403
 * `WEAKENING_NOT_ALLOWED` otherwise, nothing written); `weakening` lists what
 * an allowed change weakened. A disabled link cannot be changed (409
 * `LINK_DISABLED`), so an update never re-enables it. The NDA template is
 * pinned at creation. Watermark parts follow the watermark as at creation.
 */
export const updateLink = async (
  callerInput: ServiceCaller,
  input: unknown,
): Promise<
  LinkServiceResult<{
    link: ServiceLink;
    changed: boolean;
    weakening: LinkWeakeningReason[];
  }>
> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;

  const parsed = linkUpdateInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("Invalid link settings");
  const { linkId, openOnce, ndaTemplateId, ...settingsInput } = parsed.data;

  const current = await readOneLink(caller, linkId);
  if (!current.ok) return current.failure;
  const view = current.view;
  if (!view) return serviceNotFound("Link not found");
  if (isDisabledView(view)) {
    return linkFailure(
      "LINK_DISABLED",
      "This link is disabled and cannot be changed.",
    );
  }
  if (ndaTemplateId !== undefined && ndaTemplateId !== view.nda_template_id) {
    return linkFailure(
      "NDA_TEMPLATE_PINNED",
      "The NDA template is chosen when the link is created and cannot be changed.",
    );
  }

  const updateParsed = LinkUpdateSchema.safeParse(
    toColumnSettings(settingsInput),
  );
  if (!updateParsed.success) {
    return serviceInvalidInput("Invalid link settings");
  }
  const u: LinkUpdateInput = { ...updateParsed.data };

  // Watermark parts follow the watermark, as the app's editor sends them.
  if (WATERMARK_UPDATE_KEYS.some((key) => u[key] !== undefined)) {
    Object.assign(
      u,
      deriveLinkWatermarkColumns({
        applyWatermark: u.apply_watermark ?? view.apply_watermark,
        watermarkId:
          u.watermark_id !== undefined ? u.watermark_id : view.watermark_id,
        dynamicEmail: u.dynamic_watermark_email ?? view.dynamic_watermark_email,
        dynamicIp: u.dynamic_watermark_ip ?? view.dynamic_watermark_ip,
        dynamicDateTime:
          u.dynamic_watermark_datetime ?? view.dynamic_watermark_datetime,
      }),
    );
  }

  const changes: Record<string, Json> = {};
  if (linkUpdateTouchesEmailPolicy(u)) {
    changes.email_verification = resolveUpdatedEmailVerification(u, view);
  }
  if (u.password !== undefined) {
    try {
      changes.password_hash = u.password
        ? await bcrypt.hash(u.password, LINK_PASSWORD_BCRYPT_COST)
        : null;
    } catch (error) {
      console.error("[link-service] password hashing failed", { error });
      return serviceServerError("Unable to update the link");
    }
  }
  for (const [key, value] of Object.entries(linkUpdateDirectColumns(u))) {
    if (value !== undefined) changes[key] = value as Json;
  }
  if (u.custom_slug !== undefined) {
    const slug = normalizeLinkCustomSlug(u.custom_slug);
    if (!slug.ok) return serviceInvalidInput(slug.message);
    changes.custom_slug = slug.slug;
  }
  if (openOnce !== undefined) changes.open_once = openOnce;

  const pick = <Key extends keyof LinkView>(key: Key): LinkView[Key] =>
    key in changes ? (changes[key] as LinkView[Key]) : view[key];
  const after = gateStateOf({
    has_password:
      "password_hash" in changes
        ? changes.password_hash !== null
        : view.has_password,
    email_verification: pick("email_verification"),
    nda_gate: pick("nda_gate"),
    collect_email_for_analytics: pick("collect_email_for_analytics"),
    expires_at: pick("expires_at"),
    open_once: pick("open_once"),
    can_download: pick("can_download"),
    apply_watermark: pick("apply_watermark"),
    dynamic_watermark_email: pick("dynamic_watermark_email"),
    dynamic_watermark_ip: pick("dynamic_watermark_ip"),
    dynamic_watermark_datetime: pick("dynamic_watermark_datetime"),
    screenshot_protection: pick("screenshot_protection"),
  });
  const weakening = classifyLinkGateChange(gateStateOf(view), after, {
    setsPassword: changes.password_hash != null,
  });
  if (weakening.length > 0 && caller.capabilities?.canWeakenGates !== true) {
    return weakeningNotAllowed(weakening);
  }

  try {
    const { data, error } = await linkServiceClient().rpc(
      "service_update_link",
      {
        p_user_id: caller.userId,
        p_workspace_id: caller.workspaceId,
        p_actor: callerAuditActorJson(caller),
        p_link_id: linkId,
        p_expected_gates: view.gate_state as Json,
        p_changes: changes,
      },
    );
    if (error) {
      console.error("[link-service] update failed", { linkId, error });
      return serviceServerError("Unable to update the link");
    }
    const answer = writeAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[link-service] unexpected update answer", {
        linkId,
        issues: answer.error.issues,
      });
      return serviceServerError("Unable to update the link");
    }
    if (!answer.data.ok) return mapFailureAnswer(answer.data);
    return serviceOk({
      link: toServiceLink(answer.data.link),
      changed: answer.data.changed ?? true,
      weakening,
    });
  } catch (error) {
    console.error("[link-service] update failed", { linkId, error });
    return serviceServerError("Unable to update the link");
  }
};

// ---------------------------------------------------------------------------
// Disable
// ---------------------------------------------------------------------------

const toExtensionActor = (caller: ServiceCaller): ExtensionActor => {
  const actor = callerAuditActor(caller);
  return actor.type === "member"
    ? { type: "member", userId: actor.userId }
    : { type: actor.type, ref: actor.ref };
};

/**
 * Closes the link for good: every viewer route refuses it from the next
 * request (resolve, email code, file, download, ZIP, comments, events).
 * Repeating it changes nothing (`changed: false`, no event).
 *
 * `event` is the `link.disabled` hook payload. This service fires nothing;
 * the host wiring (item 6) emits it to add-ons after a `changed: true`
 * answer. Disabling never weakens a gate, so it needs no capability.
 */
export const disableLink = async (
  callerInput: ServiceCaller,
  input: unknown,
): Promise<
  LinkServiceResult<{
    link: ServiceLink;
    changed: boolean;
    event: LinkDisabledEvent | null;
  }>
> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;
  const parsed = linkIdInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("Invalid link id");
  const { linkId } = parsed.data;

  try {
    const { data, error } = await linkServiceClient().rpc(
      "service_disable_link",
      {
        p_user_id: caller.userId,
        p_workspace_id: caller.workspaceId,
        p_actor: callerAuditActorJson(caller),
        p_link_id: linkId,
      },
    );
    if (error) {
      console.error("[link-service] disable failed", { linkId, error });
      return serviceServerError("Unable to disable the link");
    }
    const answer = writeAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[link-service] unexpected disable answer", {
        linkId,
        issues: answer.error.issues,
      });
      return serviceServerError("Unable to disable the link");
    }
    if (!answer.data.ok) return mapFailureAnswer(answer.data);

    const link = toServiceLink(answer.data.link);
    const changed = answer.data.changed ?? true;
    // Emit point for `link.disabled` (item 6 host wiring).
    const event: LinkDisabledEvent | null = changed
      ? {
          point: "link.disabled",
          payload: {
            workspaceId: link.workspaceId,
            linkId: link.id,
            documentId: answer.data.link.document_id,
            dataRoomId: answer.data.link.data_room_id,
            actor: toExtensionActor(caller),
          },
        }
      : null;
    return serviceOk({ link, changed, event });
  } catch (error) {
    console.error("[link-service] disable failed", { linkId, error });
    return serviceServerError("Unable to disable the link");
  }
};
