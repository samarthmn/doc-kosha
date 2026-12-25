import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { verifyVerifiedEmailCookie } from "@/server/cookieHelper";
import {
  getEmailCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { TrackerResourceType } from "@/lib/analytics/publicTracker";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  isAlcSeedEmpty,
  readLinkAlcActive,
} from "@/server/linkAlc";
import { documentBelongsToLink } from "@/modules/public-links/server/accessDecision";
import { documentPasswordBeforeNda } from "@/modules/public-links/server/accessResolveOperation";
import { resolveEffectivePublicLanguage } from "@/modules/public-links/server/settings";
import {
  enforcePasswordRateLimit,
  ensureHostAccess,
  hasValidAccessCookie,
  releasePasswordCharge,
} from "@/modules/public-links/server/resolveGateHelpers";
import type { NdaSignGate } from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/nda/sign`. It runs when
 * `PUBLIC_LINK_ACCESS_DECISION=legacy`. Before anything is stored or sent it
 * runs the checks the legacy `resolve` runs before its NDA step, in its
 * order and with its answers (document link: link, language, entitlement,
 * host, verified email, allow list, plus the link's revocation and expiry;
 * then the password when the link has both an NDA and a password; room
 * link: link, language, entitlement, revocation, expiry, host, password,
 * verified email, block and allow lists, room rules), then the
 * route's own checks (NDA template, resource, disabled room).
 */
export const legacyNdaSignGate: NdaSignGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
  password,
}) => {
  const resourceType: PublicResourceType = documentId
    ? TrackerResourceType.Document
    : TrackerResourceType.DataRoom;
  const resourceId = documentId ?? (dataRoomId as string);
  const resourceColumn = documentId ? "document_id" : "data_room_id";

  // Get link and resource details
  const { data: link } = await supabase
    .from("links")
    .select(
      "workspace_id, data_room_id, nda_gate, nda_template_snapshot_html, public_language_override, revoked_at, expires_at, password_hash",
    )
    .eq("id", linkId)
    .eq(resourceColumn, resourceId)
    .maybeSingle();
  if (!link) {
    return NextResponse.json({ error: "Link not found" }, { status: 404 });
  }
  const locale = await resolveEffectivePublicLanguage({
    workspaceId: link.workspace_id,
    linkPublicLanguageOverride: link.public_language_override,
  });

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }

  if (link.revoked_at) {
    return NextResponse.json(
      { error: "Link revoked", code: "REVOKED", public_language: locale },
      { status: 410 },
    );
  }
  if (link.expires_at && new Date(link.expires_at) < new Date()) {
    return NextResponse.json(
      { error: "Link expired", code: "EXPIRED", public_language: locale },
      { status: 410 },
    );
  }

  const hostCheck = await ensureHostAccess(
    req,
    supabase,
    link.workspace_id,
    locale,
  );
  if (!hostCheck.ok) {
    return hostCheck.response;
  }

  /** The link's password: an access cookie or the password in the body. */
  const checkPassword = async (): Promise<Response | null> => {
    if (
      !link.password_hash ||
      hasValidAccessCookie(
        req,
        resourceType,
        resourceId,
        linkId,
        link.password_hash,
      )
    ) {
      return null;
    }
    if (!password) {
      return NextResponse.json(
        {
          error: "Password required",
          code: "PASSWORD_REQUIRED",
          public_language: locale,
        },
        { status: 401 },
      );
    }
    const rateLimitResponse = await enforcePasswordRateLimit(
      supabase,
      linkId,
      locale,
    );
    if (rateLimitResponse) {
      return rateLimitResponse;
    }
    const badPassword = () =>
      NextResponse.json(
        {
          error: "Incorrect password",
          code: "BAD_PASSWORD",
          public_language: locale,
        },
        { status: 401 },
      );
    try {
      if (!(await bcrypt.compare(password, link.password_hash))) {
        return badPassword();
      }
      await releasePasswordCharge(supabase, linkId);
    } catch (err) {
      console.error("[NDA Sign] Password compare failed", err);
      return badPassword();
    }
    return null;
  };

  // A room link asks for its password before the NDA step. A document link
  // with both an NDA and a password asks for it after the allow list, as
  // `resolve` does (NDA_PASSWORD_ORDER=password_first, the default); other
  // document links ask for it after the NDA step, so signing does not.
  if (resourceType === "data_room") {
    const passwordResponse = await checkPassword();
    if (passwordResponse) return passwordResponse;
  }

  const cookieName = getEmailCookieKey(resourceType, resourceId, linkId);
  const cookieValue = req.cookies.get(cookieName)?.value;
  if (!cookieValue) {
    return NextResponse.json(
      { error: "Email verification required" },
      { status: 401 },
    );
  }

  const payload = verifyVerifiedEmailCookie(cookieValue, {
    resourceType,
    resourceId,
    linkId,
  });
  if (!payload) {
    return NextResponse.json(
      { error: "Invalid or expired verification" },
      { status: 401 },
    );
  }

  const { email } = payload;

  // A room-rules read that fails refuses the signature.
  const alcRules =
    resourceType === "data_room"
      ? await readLinkAlcActive(supabase, linkId)
      : { active: false, failed: false };
  if (alcRules.failed) {
    return NextResponse.json(
      { error: "Access denied", code: "ALC_NOT_ALLOWED" },
      { status: 403 },
    );
  }
  const alcActive = alcRules.active;

  const listStatus = await fetchLinkAllowlistStatus(supabase, linkId, email);
  const emailNotAllowed = () =>
    NextResponse.json(
      {
        error: "Email not allowed",
        code: "EMAIL_NOT_ALLOWED",
        public_language: locale,
      },
      { status: 403 },
    );
  if (
    resourceType === "data_room" &&
    listStatus.isActive &&
    listStatus.emailBlocked === true
  ) {
    return emailNotAllowed();
  }
  if (!alcActive && listStatus.isActive && listStatus.emailAllowed === false) {
    return emailNotAllowed();
  }

  if (resourceType === "document" && documentPasswordBeforeNda(link)) {
    const passwordResponse = await checkPassword();
    if (passwordResponse) return passwordResponse;
  }

  const ndaTemplateSnapshotHtml = link.nda_template_snapshot_html?.trim();
  if (!ndaTemplateSnapshotHtml) {
    return NextResponse.json(
      { error: "NDA template is required" },
      { status: 400 },
    );
  }

  if (alcActive) {
    const seeds = await fetchLinkAlcViewerSeeds(supabase, {
      linkId,
      workspaceId: link.workspace_id,
      viewerEmail: listStatus.normalizedEmail ?? email,
    }).catch((error) => {
      console.error("[NDA Sign] Failed to evaluate ALC", {
        linkId,
        workspaceId: link.workspace_id,
        error,
      });
      return null;
    });

    if (!seeds || isAlcSeedEmpty(seeds)) {
      return NextResponse.json(
        { error: "Access denied", code: "ALC_NOT_ALLOWED" },
        { status: 403 },
      );
    }
  }

  const context =
    resourceType === "document"
      ? await supabase
          .from("documents")
          .select("title, workspace_id, data_room_id")
          .eq("id", resourceId)
          .maybeSingle()
      : await supabase
          .from("data_rooms")
          .select("name, workspace_id, is_disabled")
          .eq("id", resourceId)
          .maybeSingle();

  if (!context.data) {
    return NextResponse.json(
      {
        error:
          resourceType === "document"
            ? "Document not found"
            : "Data room not found",
      },
      { status: 404 },
    );
  }
  const resourceWorkspaceId = (context.data as { workspace_id?: string | null })
    .workspace_id;
  if (!resourceWorkspaceId) {
    return NextResponse.json(
      { error: "Resource has no workspace", code: "INVALID_STATE" },
      { status: 500 },
    );
  }
  if (
    !documentBelongsToLink(link, {
      workspace_id: resourceWorkspaceId,
      data_room_id:
        resourceType === "document"
          ? ((context.data as { data_room_id?: string | null }).data_room_id ??
            null)
          : resourceId,
    })
  ) {
    return NextResponse.json(
      { error: "Resource mismatch", code: "NOT_FOUND" },
      { status: 404 },
    );
  }

  if (
    resourceType === "data_room" &&
    (context.data as { is_disabled?: boolean }).is_disabled
  ) {
    return NextResponse.json(
      { error: "Data room disabled", code: "ROOM_DISABLED" },
      { status: 410 },
    );
  }

  return {
    allowed: true,
    link,
    publicLanguage: locale,
    email,
    ndaTemplateSnapshotHtml,
    resource: {
      title:
        resourceType === "document"
          ? ((context.data as { title?: string | null }).title ?? null)
          : ((context.data as { name?: string | null }).name ?? null),
      workspaceId: resourceWorkspaceId,
    },
  };
};
