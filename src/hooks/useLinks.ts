"use client";

import { useCallback, useMemo } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/browserClient";
import bcrypt from "bcryptjs";
import type { LinkCommentsVisibilityColumns } from "@/lib/commentsVisibility";
import type {
  Tables,
  TablesInsert,
  TablesUpdate,
} from "@/types/generated/supabase";
import { trackProductEvent } from "@/lib/analytics/productEvents";
import { createShortCode } from "@/lib/publicLinkPaths";
import {
  LINK_PASSWORD_BCRYPT_COST,
  LinkUpdateSchema,
  linkUpdateChangedFields,
  linkUpdateDirectColumns,
  linkUpdateTouchesEmailPolicy,
  normalizeLinkCreateSettings,
  normalizeLinkCustomSlug,
  resolveUpdatedEmailVerification,
  type LinkCreateSettingsInput,
  type LinkUpdateInput,
} from "@/modules/public-links/linkSettings";

// The settings rules live in src/modules/public-links/linkSettings.ts, shared
// with the server link service, so the app and the service store the same
// row for the same input. This hook keeps the app's browser path: it writes
// through the signed-in session and row-level security.

interface UseLinksResult {
  createLink: (
    workspaceId: string,
    input: LinkCreateSettingsInput,
    options?: { id?: string },
  ) => Promise<Tables<"links">>;
  updateLink: (
    id: string,
    updates: LinkUpdateInput,
  ) => Promise<Tables<"links">>;
}

const isUniqueViolation = (
  error: unknown,
): { isShortConflict: boolean; isCustomConflict: boolean } => {
  const code = (error as { code?: string } | null)?.code ?? "";
  const details = (
    (error as { message?: string; details?: string } | null)?.message ?? ""
  )
    .concat(" ", (error as { details?: string } | null)?.details ?? "")
    .toLowerCase();

  const isShortConflict =
    details.includes("short_code") || details.includes("uq_links_short");
  const isCustomConflict =
    details.includes("custom_slug") || details.includes("uq_links_custom");

  return {
    isShortConflict: code === "23505" && isShortConflict,
    isCustomConflict: code === "23505" && isCustomConflict,
  };
};

export const useLinks = (): UseLinksResult => {
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);

  const createLink: UseLinksResult["createLink"] = useCallback(
    async (workspaceId, input, options = {}) => {
      const normalized = normalizeLinkCreateSettings(input);
      if (!normalized.ok) {
        throw new Error(normalized.message);
      }
      const { columns: settings } = normalized.value;
      const normalizedCustomSlug = settings.custom_slug;
      if (normalizedCustomSlug) {
        const { data: existing, error: existingError } = await supabase
          .from("links")
          .select("id")
          .eq("workspace_id", workspaceId)
          .or(
            `short_code.eq.${normalizedCustomSlug},custom_slug.eq.${normalizedCustomSlug}`,
          )
          .limit(1);
        if (existingError) {
          throw existingError;
        }
        if ((existing ?? []).length > 0) {
          throw new Error("Custom URL is already in use");
        }
      }
      const ndaTemplateId = settings.nda_template_id;
      let ndaTemplateSnapshotHtml: string | null = null;
      if (settings.nda_gate && ndaTemplateId) {
        const { data: template, error: templateError } = await supabase
          .from("nda_templates")
          .select("body_html, workspace_id, archived_at")
          .eq("id", ndaTemplateId)
          .maybeSingle();

        if (templateError || !template) {
          throw new Error("Selected NDA template not found");
        }
        if (template.workspace_id !== workspaceId) {
          throw new Error("Selected NDA template does not belong to workspace");
        }
        if (template.archived_at) {
          throw new Error("Selected NDA template is archived");
        }

        ndaTemplateSnapshotHtml = template.body_html;
      }

      const { data: userRes, error: userErr } = await supabase.auth.getUser();
      if (userErr || !userRes?.user) {
        throw new Error("Unauthorized");
      }

      const password_hash = normalized.value.password
        ? await bcrypt.hash(
            normalized.value.password,
            LINK_PASSWORD_BCRYPT_COST,
          )
        : null;

      let createdLink: Tables<"links"> | null = null;
      let attempt = 0;

      while (!createdLink && attempt < 5) {
        attempt += 1;
        const shortCode = createShortCode();
        const { data: shortCodeTaken, error: shortCodeTakenError } =
          await supabase
            .from("links")
            .select("id")
            .or(`short_code.eq.${shortCode},custom_slug.eq.${shortCode}`)
            .limit(1);
        if (shortCodeTakenError) {
          throw shortCodeTakenError;
        }
        if ((shortCodeTaken ?? []).length > 0) {
          continue;
        }

        const linkInsert: TablesInsert<"links"> &
          LinkCommentsVisibilityColumns = {
          ...(options.id ? { id: options.id } : {}),
          ...settings,
          workspace_id: workspaceId,
          folder_id: null,
          password_hash,
          short_code: shortCode,
          nda_template_snapshot_html: ndaTemplateSnapshotHtml,
          revoked_at: null,
          created_by: userRes.user.id,
        };
        const { data, error } = await supabase
          .from("links")
          // Widened to the generated type until it is regenerated with the
          // Sprint 3 column; the object still carries comments_visibility.
          .insert(linkInsert as TablesInsert<"links">)
          .select("*")
          .single();

        if (!error && data) {
          createdLink = data as Tables<"links">;
          break;
        }

        const { isShortConflict, isCustomConflict } = isUniqueViolation(error);
        if (isCustomConflict) {
          throw new Error("Custom URL is already in use");
        }
        if (isShortConflict) {
          continue;
        }

        throw error ?? new Error("Create failed");
      }

      if (!createdLink) {
        throw new Error("Unable to generate a unique short URL");
      }

      const data = createdLink;

      trackProductEvent("link_created", {
        link_id: data.id,
        workspace_id: workspaceId,
        document_id: data.document_id ?? undefined,
        data_room_id: data.data_room_id ?? undefined,
        can_download: data.can_download,
        apply_watermark: data.apply_watermark,
        email_verification: data.email_verification,
        nda_gate: data.nda_gate,
        screenshot_protection: data.screenshot_protection,
        show_feedback: data.show_feedback,
        show_qas: data.show_qas,
        collect_email_for_analytics: data.collect_email_for_analytics,
      });

      return data as Tables<"links">;
    },
    [supabase],
  );

  const updateLink: UseLinksResult["updateLink"] = useCallback(
    async (id, updatesInput) => {
      const parsed = LinkUpdateSchema.safeParse(updatesInput);
      if (!parsed.success) {
        throw new Error("Invalid payload");
      }
      const u = parsed.data;
      const updates: TablesUpdate<"links"> & LinkCommentsVisibilityColumns = {};
      if (linkUpdateTouchesEmailPolicy(u)) {
        const { data: currentLink, error: currentLinkError } = await supabase
          .from("links")
          .select(
            "email_verification, nda_gate, collect_email_for_analytics, dynamic_watermark_email",
          )
          .eq("id", id)
          .maybeSingle();
        if (currentLinkError || !currentLink) {
          throw currentLinkError ?? new Error("Link not found");
        }
        updates.email_verification = resolveUpdatedEmailVerification(
          u,
          currentLink,
        );
      }
      if (u.password !== undefined) {
        updates.password_hash = u.password
          ? await bcrypt.hash(u.password, LINK_PASSWORD_BCRYPT_COST)
          : null;
      }
      Object.assign(updates, linkUpdateDirectColumns(u));
      if (u.custom_slug !== undefined) {
        const { data: linkRow, error: linkRowError } = await supabase
          .from("links")
          .select("workspace_id")
          .eq("id", id)
          .maybeSingle();
        if (linkRowError || !linkRow?.workspace_id) {
          throw linkRowError ?? new Error("Link not found");
        }
        const workspaceId = linkRow.workspace_id;

        const slug = normalizeLinkCustomSlug(u.custom_slug);
        if (!slug.ok) {
          throw new Error(slug.message);
        }
        const normalizedCustomSlug = slug.slug;
        if (normalizedCustomSlug) {
          const { data: existing, error: existingError } = await supabase
            .from("links")
            .select("id")
            .eq("workspace_id", workspaceId)
            .neq("id", id)
            .or(
              `short_code.eq.${normalizedCustomSlug},custom_slug.eq.${normalizedCustomSlug}`,
            )
            .limit(1);
          if (existingError) {
            throw existingError;
          }
          if ((existing ?? []).length > 0) {
            throw new Error("Custom URL is already in use");
          }
        }
        updates.custom_slug = normalizedCustomSlug;
      }

      const { data, error } = await supabase
        .from("links")
        // Widened until the generated type has comments_visibility.
        .update(updates as TablesUpdate<"links">)
        .eq("id", id)
        .select("*")
        .single();
      if (error || !data) {
        const { isCustomConflict } = isUniqueViolation(error);
        if (isCustomConflict) {
          throw new Error("Custom URL is already in use");
        }
        throw error ?? new Error("Update failed");
      }

      const changedFields = linkUpdateChangedFields(u);

      trackProductEvent("link_updated", {
        link_id: data.id,
        workspace_id: data.workspace_id,
        document_id: data.document_id ?? undefined,
        data_room_id: data.data_room_id ?? undefined,
        changed_fields: changedFields,
      });

      return data as Tables<"links">;
    },
    [supabase],
  );

  return { createLink, updateLink };
};
