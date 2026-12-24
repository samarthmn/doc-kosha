import { z } from "zod";
import {
  CommentsVisibilitySchema,
  LinkSettingsSchema,
  type LinkSettingsInput,
} from "@/lib/validators/links";
import type {
  CommentsVisibility,
  LinkCommentsVisibilityColumns,
} from "@/lib/commentsVisibility";
import { isValidShareSlug, normalizeShareSlug } from "@/lib/publicLinkPaths";
import {
  requiresVerifiedViewerEmail,
  resolveStoredEmailVerification,
} from "@/lib/publicLinkEmailPolicy";
import { PUBLIC_LANGUAGE_VALUES } from "@/modules/public-links/types";
import type { TablesUpdate } from "@/types/generated/supabase";

// Link settings, one set of rules for every writer (Pre-AI, item 3).
//
// The app's browser path (src/hooks/useLinks.ts) and the server service
// (src/modules/public-links/server/linkService.ts) both turn their input into
// `links` columns here, so the same input stores the same row. This module is
// pure: no database, no hashing, no React. Callers hash the password with
// `LINK_PASSWORD_BCRYPT_COST` and do the lookups (custom URL in use, NDA
// template) themselves.
//
// `classifyLinkGateChange` names every change that makes a link easier to
// open. The service refuses such a change unless the caller has
// `capabilities.canWeakenGates`.

/** bcrypt cost for link passwords. The browser path has always used 10. */
export const LINK_PASSWORD_BCRYPT_COST = 10;

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/** What a create accepts: `LinkSettingsSchema`'s input, before defaults. */
export type LinkCreateSettingsInput = z.input<typeof LinkSettingsSchema>;

/**
 * Every `links` column a create sets from the settings. The writer adds
 * `workspace_id`, `short_code`, `password_hash`, `nda_template_snapshot_html`,
 * `created_by` and, for the browser path, `revoked_at: null` and
 * `folder_id: null`.
 */
export type LinkCreateColumns = {
  document_id: string | null;
  data_room_id: string | null;
  name: string;
  custom_slug: string | null;
  email_notify: boolean;
  expires_at: string | null;
  can_download: boolean;
  email_verification: boolean;
  screenshot_protection: boolean;
  apply_watermark: boolean;
  watermark_id: string | null;
  dynamic_watermark_variables: boolean;
  dynamic_watermark_email: boolean;
  dynamic_watermark_ip: boolean;
  dynamic_watermark_datetime: boolean;
  nda_gate: boolean;
  nda_template_id: string | null;
  show_qas: boolean;
  curated_qas: Array<{ question: string; answer: string }>;
  show_feedback: boolean;
  comments_enabled: boolean;
  collect_email_for_analytics: boolean;
  public_language_override: LinkSettingsInput["public_language_override"];
  comments_visibility: CommentsVisibility;
};

export type NormalizedLinkCreate = {
  columns: LinkCreateColumns;
  /** The password to hash, or null for a link without one. */
  password: string | null;
};

/** Messages are the ones the app has always shown. */
export type LinkSettingsFailure = {
  ok: false;
  reason: "invalid_settings" | "invalid_custom_slug" | "nda_template_required";
  message: string;
};

export type LinkCustomSlugResult =
  { ok: true; slug: string | null } | LinkSettingsFailure;

/**
 * A custom URL as stored: trimmed, normalized, or null when empty. Refuses a
 * value that normalizes to nothing or to an invalid slug.
 */
export const normalizeLinkCustomSlug = (
  value: string | null | undefined,
): LinkCustomSlugResult => {
  const requested = (value ?? "").trim();
  if (!requested) return { ok: true, slug: null };
  const normalized = normalizeShareSlug(requested);
  if (!normalized || !isValidShareSlug(normalized)) {
    return {
      ok: false,
      reason: "invalid_custom_slug",
      message: "Custom URL is invalid",
    };
  }
  return { ok: true, slug: normalized };
};

/**
 * The dynamic watermark columns for a watermark setting: every dynamic part
 * is off and no template is kept when the watermark is off, and
 * `dynamic_watermark_variables` is true when any part is on.
 */
export const deriveLinkWatermarkColumns = (input: {
  applyWatermark: boolean;
  watermarkId: string | null;
  dynamicEmail: boolean;
  dynamicIp: boolean;
  dynamicDateTime: boolean;
}): Pick<
  LinkCreateColumns,
  | "apply_watermark"
  | "watermark_id"
  | "dynamic_watermark_variables"
  | "dynamic_watermark_email"
  | "dynamic_watermark_ip"
  | "dynamic_watermark_datetime"
> => {
  const apply = input.applyWatermark;
  const email = apply && input.dynamicEmail;
  const ip = apply && input.dynamicIp;
  const dateTime = apply && input.dynamicDateTime;
  return {
    apply_watermark: apply,
    watermark_id: apply ? input.watermarkId : null,
    dynamic_watermark_variables: email || ip || dateTime,
    dynamic_watermark_email: email,
    dynamic_watermark_ip: ip,
    dynamic_watermark_datetime: dateTime,
  };
};

/**
 * Validates create settings and turns them into columns, with the rules the
 * app has always applied: the email check is on whenever email collection or
 * a dynamic email watermark needs it, a custom URL is normalized, dynamic
 * watermark parts need the watermark, an NDA needs a template (and keeps none
 * without the gate), and comment privacy applies to document links only.
 */
export const normalizeLinkCreateSettings = (
  input: LinkCreateSettingsInput,
): { ok: true; value: NormalizedLinkCreate } | LinkSettingsFailure => {
  const requiresEmailVerification = resolveStoredEmailVerification({
    emailVerification: input.email_verification,
    collectEmailForAnalytics: input.collect_email_for_analytics,
    dynamicWatermarkEmail: input.dynamic_watermark_email,
  });
  const parsed = LinkSettingsSchema.safeParse({
    ...input,
    email_verification: requiresEmailVerification,
  });
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_settings",
      message: "Invalid link settings",
    };
  }
  const payload = parsed.data;

  const slug = normalizeLinkCustomSlug(payload.custom_slug);
  if (!slug.ok) return slug;

  if (payload.nda_gate && !payload.nda_template_id) {
    return {
      ok: false,
      reason: "nda_template_required",
      message: "NDA template is required when NDA gating is enabled",
    };
  }

  const documentId = payload.document_id ?? null;
  const watermark = deriveLinkWatermarkColumns({
    applyWatermark: payload.apply_watermark ?? false,
    watermarkId: payload.watermark_id ?? null,
    dynamicEmail: payload.dynamic_watermark_email ?? false,
    dynamicIp: payload.dynamic_watermark_ip ?? false,
    dynamicDateTime: payload.dynamic_watermark_datetime ?? false,
  });

  return {
    ok: true,
    value: {
      password: payload.password ? payload.password : null,
      columns: {
        document_id: documentId,
        data_room_id: payload.data_room_id ?? null,
        name: payload.name,
        custom_slug: slug.slug,
        email_notify: payload.email_notify ?? false,
        expires_at: payload.expires_at ?? null,
        can_download: payload.can_download ?? false,
        email_verification: Boolean(payload.email_verification),
        screenshot_protection: payload.screenshot_protection ?? true,
        ...watermark,
        nda_gate: payload.nda_gate ?? false,
        nda_template_id: payload.nda_gate
          ? (payload.nda_template_id ?? null)
          : null,
        show_qas: payload.show_qas ?? false,
        curated_qas: payload.curated_qas ?? [],
        show_feedback: payload.show_feedback ?? true,
        comments_enabled: payload.comments_enabled ?? false,
        collect_email_for_analytics:
          payload.collect_email_for_analytics ?? false,
        public_language_override: payload.public_language_override ?? null,
        // Comments exist on document links only; room links stay shared.
        comments_visibility: documentId
          ? payload.comments_visibility
          : "shared",
      },
    },
  };
};

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

// Note: nda_template_id is intentionally excluded from updates
// because NDA templates are pinned at link creation and cannot be changed
// (the trg_prevent_nda_template_change trigger refuses it as well).
export const LinkUpdateSchema = z.object({
  password: z.string().max(256).optional().nullable(),
  email_notify: z.boolean().optional(),
  expires_at: z.string().datetime().optional().nullable(),
  can_download: z.boolean().optional(),
  email_verification: z.boolean().optional(),
  screenshot_protection: z.boolean().optional(),
  apply_watermark: z.boolean().optional(),
  dynamic_watermark_variables: z.boolean().optional(),
  watermark_id: z.string().uuid().optional().nullable(),
  dynamic_watermark_email: z.boolean().optional(),
  dynamic_watermark_ip: z.boolean().optional(),
  dynamic_watermark_datetime: z.boolean().optional(),
  nda_gate: z.boolean().optional(),
  show_qas: z.boolean().optional(),
  curated_qas: z
    .array(
      z.object({
        question: z.string().min(1).max(500),
        answer: z.string().min(1).max(2000),
      }),
    )
    .optional(),
  show_feedback: z.boolean().optional(),
  comments_enabled: z.boolean().optional(),
  // Changing it never changes existing threads: each keeps its own mode.
  comments_visibility: CommentsVisibilitySchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  custom_slug: z.string().trim().max(64).optional().nullable(),
  collect_email_for_analytics: z.boolean().optional(),
  public_language_override: z
    .enum(PUBLIC_LANGUAGE_VALUES)
    .optional()
    .nullable(),
});

export type LinkUpdateInput = z.infer<typeof LinkUpdateSchema>;

/** The update columns that depend on the stored email policy. */
export type LinkEmailPolicyColumns = {
  email_verification: boolean;
  collect_email_for_analytics: boolean;
  dynamic_watermark_email: boolean;
};

/** True when the update changes a setting the stored email check follows. */
export const linkUpdateTouchesEmailPolicy = (updates: LinkUpdateInput) =>
  [
    updates.email_verification,
    updates.nda_gate,
    updates.collect_email_for_analytics,
    updates.dynamic_watermark_email,
  ].some((value) => value !== undefined);

/**
 * The stored email check after an update that touches the email policy:
 * each setting the update leaves out keeps its stored value.
 */
export const resolveUpdatedEmailVerification = (
  updates: LinkUpdateInput,
  current: LinkEmailPolicyColumns,
): boolean =>
  resolveStoredEmailVerification({
    emailVerification: updates.email_verification ?? current.email_verification,
    collectEmailForAnalytics:
      updates.collect_email_for_analytics ??
      current.collect_email_for_analytics,
    dynamicWatermarkEmail:
      updates.dynamic_watermark_email ?? current.dynamic_watermark_email,
  });

/**
 * The columns an update copies as given. Leaves out `email_verification`
 * (see `resolveUpdatedEmailVerification`), the password (hashed by the
 * caller) and the custom URL (normalized and checked by the caller).
 */
export const linkUpdateDirectColumns = (
  u: LinkUpdateInput,
): TablesUpdate<"links"> & LinkCommentsVisibilityColumns => {
  const updates: TablesUpdate<"links"> & LinkCommentsVisibilityColumns = {};
  if (u.email_notify !== undefined) updates.email_notify = u.email_notify;
  if (u.expires_at !== undefined) updates.expires_at = u.expires_at;
  if (u.can_download !== undefined) updates.can_download = u.can_download;
  if (u.screenshot_protection !== undefined)
    updates.screenshot_protection = u.screenshot_protection;
  if (u.apply_watermark !== undefined)
    updates.apply_watermark = u.apply_watermark;
  if (u.watermark_id !== undefined) updates.watermark_id = u.watermark_id;
  if (u.dynamic_watermark_variables !== undefined)
    updates.dynamic_watermark_variables = u.dynamic_watermark_variables;
  if (u.dynamic_watermark_email !== undefined)
    updates.dynamic_watermark_email = u.dynamic_watermark_email;
  if (u.dynamic_watermark_ip !== undefined)
    updates.dynamic_watermark_ip = u.dynamic_watermark_ip;
  if (u.dynamic_watermark_datetime !== undefined)
    updates.dynamic_watermark_datetime = u.dynamic_watermark_datetime;
  if (u.nda_gate !== undefined) updates.nda_gate = u.nda_gate;
  if (u.show_qas !== undefined) updates.show_qas = u.show_qas;
  if (u.curated_qas !== undefined) updates.curated_qas = u.curated_qas;
  if (u.show_feedback !== undefined) updates.show_feedback = u.show_feedback;
  if (u.comments_enabled !== undefined)
    updates.comments_enabled = u.comments_enabled;
  if (u.comments_visibility !== undefined)
    updates.comments_visibility = u.comments_visibility;
  if (u.name !== undefined) updates.name = u.name;
  if (u.collect_email_for_analytics !== undefined)
    updates.collect_email_for_analytics = u.collect_email_for_analytics;
  if (u.public_language_override !== undefined)
    updates.public_language_override = u.public_language_override;
  return updates;
};

/** The settings an update names, for product events. */
export const linkUpdateChangedFields = (u: LinkUpdateInput): string[] =>
  Object.entries(u)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);

// ---------------------------------------------------------------------------
// Gates: what makes a link harder or easier to open
// ---------------------------------------------------------------------------

/** The stored settings that decide how hard a link is to open. */
export type LinkGateState = {
  hasPassword: boolean;
  emailVerification: boolean;
  ndaGate: boolean;
  collectEmailForAnalytics: boolean;
  /** ISO timestamp, or null for no expiry. */
  expiresAt: string | null;
  openOnce: boolean;
  canDownload: boolean;
  applyWatermark: boolean;
  dynamicWatermarkEmail: boolean;
  dynamicWatermarkIp: boolean;
  dynamicWatermarkDatetime: boolean;
  screenshotProtection: boolean;
};

/** One way a change makes a link easier to open. */
export type LinkWeakeningReason =
  | "password_removed"
  | "password_replaced"
  | "email_verification_removed"
  | "verified_email_no_longer_required"
  | "nda_removed"
  | "expiry_removed"
  | "expiry_extended"
  | "open_once_removed"
  | "download_allowed"
  | "watermark_removed"
  | "dynamic_watermark_removed"
  | "screenshot_protection_removed";

const timeOf = (value: string | null): number | null => {
  if (value === null) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

/** What an update does besides the resulting gates. */
export type LinkGateChange = {
  /** The update sets a new password (any non-empty value). */
  setsPassword?: boolean;
};

/**
 * Every way `after` is easier to open than `before`. Empty when the change
 * keeps or tightens every gate. Removing a password weakens, and so does
 * replacing an existing one (`change.setsPassword` on a link that had a
 * password): the caller knows the new password, so the gate is open to them
 * (the old hash cannot be compared, so the same password also counts).
 * Adding a password to a link that had none, adding a gate, an earlier
 * expiry and other settings (name, language, Q&A, comments, notifications,
 * custom URL) never weaken.
 */
export const classifyLinkGateChange = (
  before: LinkGateState,
  after: LinkGateState,
  change: LinkGateChange = {},
): LinkWeakeningReason[] => {
  const reasons: LinkWeakeningReason[] = [];
  if (before.hasPassword && !after.hasPassword)
    reasons.push("password_removed");
  else if (before.hasPassword && change.setsPassword === true)
    reasons.push("password_replaced");
  if (before.emailVerification && !after.emailVerification)
    reasons.push("email_verification_removed");
  const requiredEmail = (state: LinkGateState) =>
    requiresVerifiedViewerEmail({
      emailVerification: state.emailVerification,
      ndaGate: state.ndaGate,
      collectEmailForAnalytics: state.collectEmailForAnalytics,
      dynamicWatermarkEmail:
        state.applyWatermark && state.dynamicWatermarkEmail,
    });
  if (requiredEmail(before) && !requiredEmail(after))
    reasons.push("verified_email_no_longer_required");
  if (before.ndaGate && !after.ndaGate) reasons.push("nda_removed");

  if (before.expiresAt !== null && after.expiresAt !== before.expiresAt) {
    if (after.expiresAt === null) {
      reasons.push("expiry_removed");
    } else {
      const beforeTime = timeOf(before.expiresAt);
      const afterTime = timeOf(after.expiresAt);
      // An unreadable value counts as later: fail closed.
      if (beforeTime === null || afterTime === null || afterTime > beforeTime)
        reasons.push("expiry_extended");
    }
  }

  if (before.openOnce && !after.openOnce) reasons.push("open_once_removed");
  if (!before.canDownload && after.canDownload)
    reasons.push("download_allowed");
  if (before.applyWatermark && !after.applyWatermark) {
    reasons.push("watermark_removed");
  } else if (
    before.applyWatermark &&
    after.applyWatermark &&
    ((before.dynamicWatermarkEmail && !after.dynamicWatermarkEmail) ||
      (before.dynamicWatermarkIp && !after.dynamicWatermarkIp) ||
      (before.dynamicWatermarkDatetime && !after.dynamicWatermarkDatetime))
  ) {
    reasons.push("dynamic_watermark_removed");
  }
  if (before.screenshotProtection && !after.screenshotProtection)
    reasons.push("screenshot_protection_removed");
  return reasons;
};
