import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { hasWorkspaceEntitlement } from "@/server/workspaceEntitlement";
import type { PublicResourceType } from "@/server/cookieConstants";
import { fetchLinkAllowlistStatus } from "@/server/linkAllowlist";
import {
  fetchLinkAlcViewerSeeds,
  filterDataRoomContentByAlc,
  isAlcSeedEmpty,
  isLinkAlcActive,
} from "@/server/linkAlc";
import { documentBelongsToLink } from "@/modules/public-links/server/accessDecision";
import { documentPasswordBeforeNda } from "@/modules/public-links/server/accessResolveOperation";
import { resolveEffectivePublicLanguage } from "@/modules/public-links/server/settings";
import { requiresVerifiedViewerEmail } from "@/lib/publicLinkEmailPolicy";
import { fetchAllRows, loadWholeLists } from "@/lib/pagedQuery";
import {
  buildNdaGateResponse,
  enforceBandwidthLimit,
  enforcePasswordRateLimit,
  ensureHostAccess,
  hasValidAccessCookie,
  readVerifiedEmail,
  releasePasswordCharge,
} from "@/modules/public-links/server/resolveGateHelpers";
import {
  ROOM_LIST_FAILED_MESSAGE,
  type ResolveGate,
  type ResolveGateAccess,
  type ResolveGateInput,
} from "./handler";

/**
 * The legacy gate stage of `POST /api/public/links/resolve`: the route's
 * checks before Sprint 3, unchanged (the room flows already refused a
 * disabled room). It runs when `PUBLIC_LINK_ACCESS_DECISION=legacy`.
 */
export const legacyResolveGate: ResolveGate = (input) => {
  if (input.documentId && input.dataRoomId) {
    return legacyDataRoomDocumentGate({
      ...input,
      documentId: input.documentId,
      dataRoomId: input.dataRoomId,
    });
  }
  if (input.documentId) {
    return legacyDocumentGate({ ...input, documentId: input.documentId });
  }
  return legacyDataRoomGate({
    ...input,
    dataRoomId: input.dataRoomId as string,
  });
};

const legacyDocumentGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  password,
}: ResolveGateInput & { documentId: string }): Promise<
  Response | ResolveGateAccess
> => {
  const { data: link, error: linkError } = await supabase
    .from("links")
    .select("*")
    .eq("id", linkId)
    .eq("document_id", documentId)
    .maybeSingle();
  if (linkError || !link) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }
  const publicLanguage = await resolveEffectivePublicLanguage({
    workspaceId: link.workspace_id,
    linkPublicLanguageOverride: link.public_language_override,
  });

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json(
      {
        error: "Link not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }

  const hostCheck = await ensureHostAccess(
    req,
    supabase,
    link.workspace_id,
    publicLanguage,
  );
  if (!hostCheck.ok) {
    return hostCheck.response;
  }

  const resourceType: PublicResourceType = "document";
  const cookieVerifiedEmail = readVerifiedEmail(
    req,
    resourceType,
    documentId,
    linkId,
  );
  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    linkId,
    cookieVerifiedEmail,
  );
  const verifiedEmail =
    allowlistStatus.normalizedEmail ?? cookieVerifiedEmail ?? null;
  const requiresVerifiedEmail = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: link.collect_email_for_analytics,
    dynamicWatermarkEmail: link.apply_watermark && link.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive,
  });

  if (requiresVerifiedEmail && !verifiedEmail) {
    return NextResponse.json(
      {
        error: "Email verification required",
        code: "EMAIL_OTP_REQUIRED",
        public_language: publicLanguage,
      },
      { status: 401 },
    );
  }
  if (allowlistStatus.isActive && allowlistStatus.emailAllowed === false) {
    return NextResponse.json(
      {
        error: "Email not allowed",
        code: "EMAIL_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }

  let passwordMatches = hasValidAccessCookie(
    req,
    "document",
    documentId,
    linkId,
    link.password_hash,
  );
  /** The password step; null when it passes. */
  const checkPassword = async (): Promise<Response | null> => {
    if (!link.password_hash || passwordMatches) return null;
    if (!password) {
      return NextResponse.json(
        {
          error: "Password required",
          code: "PASSWORD_REQUIRED",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
    const rateLimitResponse = await enforcePasswordRateLimit(
      supabase,
      linkId,
      publicLanguage,
    );
    if (rateLimitResponse) {
      return rateLimitResponse;
    }
    try {
      passwordMatches = await bcrypt.compare(password, link.password_hash);
    } catch (err) {
      console.error("[Resolve API] Password compare failed", err);
      return NextResponse.json(
        {
          error: "Incorrect password",
          code: "BAD_PASSWORD",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
    if (passwordMatches) {
      await releasePasswordCharge(supabase, linkId);
    }
    if (!passwordMatches) {
      return NextResponse.json(
        {
          error: "Incorrect password",
          code: "BAD_PASSWORD",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
    return null;
  };

  // A link with both an NDA and a password asks for the password first
  // (NDA_PASSWORD_ORDER=password_first, the default): email code, password,
  // signature. Otherwise the password follows the NDA step, as before.
  const passwordFirst = documentPasswordBeforeNda(link);
  if (passwordFirst) {
    const passwordResponse = await checkPassword();
    if (passwordResponse) return passwordResponse;
  }

  if (link.nda_gate) {
    if (!verifiedEmail) {
      return buildNdaGateResponse(
        supabase,
        link,
        "Email verification required for NDA",
        "NDA_SIGN_REQUIRED",
        publicLanguage,
        verifiedEmail,
      );
    }
    const { data: sig } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", verifiedEmail)
      .maybeSingle();
    if (!sig) {
      return buildNdaGateResponse(
        supabase,
        link,
        "NDA signature required",
        "NDA_SIGN_REQUIRED",
        publicLanguage,
        verifiedEmail,
      );
    }
    if (!sig.signed_pdf_path) {
      return buildNdaGateResponse(
        supabase,
        link,
        "Signed NDA is being prepared",
        "NDA_PDF_PENDING",
        publicLanguage,
        verifiedEmail,
      );
    }
  }

  if (!passwordFirst) {
    const passwordResponse = await checkPassword();
    if (passwordResponse) return passwordResponse;
  }

  const bandwidthLimitResponse = await enforceBandwidthLimit(
    link.workspace_id,
    publicLanguage,
  );
  if (bandwidthLimitResponse) {
    return bandwidthLimitResponse;
  }

  return {
    allowed: true,
    kind: "document",
    link,
    publicLanguage,
    host: hostCheck.context,
    verifiedEmail,
    documentId,
    passwordMatches,
  };
};

const legacyDataRoomGate = async ({
  req,
  supabase,
  linkId,
  dataRoomId: requestedDataRoomId,
  password,
}: ResolveGateInput & { dataRoomId: string }): Promise<
  Response | ResolveGateAccess
> => {
  const { data: link, error: linkError } = await supabase
    .from("links")
    .select("*")
    .eq("id", linkId)
    .maybeSingle();
  if (linkError || !link) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }
  const publicLanguage = await resolveEffectivePublicLanguage({
    workspaceId: link.workspace_id,
    linkPublicLanguageOverride: link.public_language_override,
  });

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json(
      {
        error: "Link not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }

  const resolvedDataRoomId =
    (link as { data_room_id?: string | null }).data_room_id || null;
  if (!resolvedDataRoomId) {
    return NextResponse.json(
      {
        error: "Link not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }
  if (
    requestedDataRoomId &&
    requestedDataRoomId !== resolvedDataRoomId &&
    process.env.NODE_ENV !== "production"
  ) {
    console.warn(
      "[Resolve Data Room] Requested room id does not match stored id",
      {
        requestedDataRoomId,
        resolvedDataRoomId,
        linkId,
      },
    );
  }

  // Fail fast before doing any heavier work (custom domain checks, allowlist, etc).
  const now = new Date();
  if (link.revoked_at) {
    return NextResponse.json(
      {
        error: "Link revoked",
        code: "REVOKED",
        public_language: publicLanguage,
      },
      { status: 410 },
    );
  }
  if (link.expires_at && new Date(link.expires_at) < now) {
    return NextResponse.json(
      {
        error: "Link expired",
        code: "EXPIRED",
        public_language: publicLanguage,
      },
      { status: 410 },
    );
  }

  const hostCheck = await ensureHostAccess(
    req,
    supabase,
    link.workspace_id,
    publicLanguage,
  );
  if (!hostCheck.ok) {
    return hostCheck.response;
  }

  const resourceType: PublicResourceType = "data_room";
  const cookieVerifiedEmail = readVerifiedEmail(
    req,
    resourceType,
    resolvedDataRoomId,
    linkId,
  );

  const dataRoomAccessValid = hasValidAccessCookie(
    req,
    "data_room",
    resolvedDataRoomId,
    linkId,
    link.password_hash,
  );

  if (link.password_hash && !dataRoomAccessValid) {
    if (!password) {
      return NextResponse.json(
        {
          error: "Password required",
          code: "PASSWORD_REQUIRED",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
    const rateLimitResponse = await enforcePasswordRateLimit(
      supabase,
      linkId,
      publicLanguage,
    );
    if (rateLimitResponse) {
      return rateLimitResponse;
    }
    try {
      const passwordMatches = await bcrypt.compare(
        password,
        link.password_hash,
      );
      if (!passwordMatches) {
        return NextResponse.json(
          {
            error: "Incorrect password",
            code: "BAD_PASSWORD",
            public_language: publicLanguage,
          },
          { status: 401 },
        );
      }
      await releasePasswordCharge(supabase, linkId);
    } catch (err) {
      console.error("[Resolve Data Room] Password compare failed", err);
      return NextResponse.json(
        {
          error: "Incorrect password",
          code: "BAD_PASSWORD",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
  }

  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    linkId,
    cookieVerifiedEmail,
  );
  const alcActive = await isLinkAlcActive(supabase, linkId);
  const verifiedEmail =
    allowlistStatus.normalizedEmail ?? cookieVerifiedEmail ?? null;
  const requiresVerifiedEmail = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: link.collect_email_for_analytics,
    dynamicWatermarkEmail: link.apply_watermark && link.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive || alcActive,
  });

  if (requiresVerifiedEmail && !verifiedEmail) {
    return NextResponse.json(
      {
        error: "Email verification required",
        code: "EMAIL_OTP_REQUIRED",
        public_language: publicLanguage,
      },
      { status: 401 },
    );
  }
  if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
    return NextResponse.json(
      {
        error: "Email not allowed",
        code: "EMAIL_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }
  if (
    !alcActive &&
    allowlistStatus.isActive &&
    allowlistStatus.emailAllowed === false
  ) {
    return NextResponse.json(
      {
        error: "Email not allowed",
        code: "EMAIL_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }

  const alcSeeds =
    alcActive && verifiedEmail
      ? await fetchLinkAlcViewerSeeds(supabase, {
          linkId,
          workspaceId: link.workspace_id,
          viewerEmail: verifiedEmail,
        }).catch((error) => {
          console.error("[Resolve Data Room] Failed to evaluate ALC", {
            linkId,
            workspaceId: link.workspace_id,
            error,
          });
          return null;
        })
      : null;

  if (alcActive && (!alcSeeds || isAlcSeedEmpty(alcSeeds))) {
    return NextResponse.json(
      {
        error: "Access denied",
        code: "ALC_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }

  if (link.nda_gate) {
    if (!verifiedEmail) {
      return buildNdaGateResponse(
        supabase,
        link,
        "Email verification required for NDA",
        "NDA_SIGN_REQUIRED",
        publicLanguage,
        verifiedEmail,
      );
    }
    const { data: ndaSignature, error: ndaError } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", verifiedEmail)
      .maybeSingle();
    if (ndaError) {
      console.error("[Resolve Data Room] NDA lookup failed", ndaError);
    }
    if (!ndaSignature) {
      return buildNdaGateResponse(
        supabase,
        link,
        "NDA signature required",
        "NDA_SIGN_REQUIRED",
        publicLanguage,
        verifiedEmail,
      );
    }
    if (!ndaSignature.signed_pdf_path) {
      return buildNdaGateResponse(
        supabase,
        link,
        "Signed NDA is being prepared",
        "NDA_PDF_PENDING",
        publicLanguage,
        verifiedEmail,
      );
    }
  }

  const bandwidthLimitResponse = await enforceBandwidthLimit(
    link.workspace_id,
    publicLanguage,
  );
  if (bandwidthLimitResponse) {
    return bandwidthLimitResponse;
  }

  const { data: room } = await supabase
    .from("data_rooms")
    .select("id, name, description, workspace_id, created_at, is_disabled")
    .eq("id", resolvedDataRoomId)
    .maybeSingle();

  if (!room || room.workspace_id !== link.workspace_id) {
    return NextResponse.json(
      {
        error: "Data room not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }
  if (room.is_disabled) {
    return NextResponse.json(
      {
        error: "Link unavailable",
        code: "ROOM_DISABLED",
        public_language: publicLanguage,
      },
      { status: 410 },
    );
  }

  return {
    allowed: true,
    kind: "data_room",
    link,
    publicLanguage,
    host: hostCheck.context,
    verifiedEmail,
    dataRoomId: resolvedDataRoomId,
    room,
    permissions:
      alcActive && alcSeeds
        ? { restricted: true, seeds: alcSeeds }
        : { restricted: false },
  };
};

const legacyDataRoomDocumentGate = async ({
  req,
  supabase,
  linkId,
  documentId,
  dataRoomId,
  password,
}: ResolveGateInput & { documentId: string; dataRoomId: string }): Promise<
  Response | ResolveGateAccess
> => {
  const { data: link, error: linkError } = await supabase
    .from("links")
    .select("*")
    .eq("id", linkId)
    .eq("data_room_id", dataRoomId)
    .maybeSingle();
  if (linkError || !link) {
    return NextResponse.json(
      { error: "Link not found", code: "NOT_FOUND" },
      { status: 404 },
    );
  }
  const publicLanguage = await resolveEffectivePublicLanguage({
    workspaceId: link.workspace_id,
    linkPublicLanguageOverride: link.public_language_override,
  });

  const hasEntitlement = await hasWorkspaceEntitlement(link.workspace_id);
  if (!hasEntitlement) {
    return NextResponse.json(
      {
        error: "Link not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }

  const hostCheck = await ensureHostAccess(
    req,
    supabase,
    link.workspace_id,
    publicLanguage,
  );
  if (!hostCheck.ok) {
    return hostCheck.response;
  }

  const documentAccessValid = hasValidAccessCookie(
    req,
    "document",
    documentId,
    linkId,
    link.password_hash,
  );
  const dataRoomAccessValid = hasValidAccessCookie(
    req,
    "data_room",
    dataRoomId,
    linkId,
    link.password_hash,
  );
  const hasAccessCookie = documentAccessValid || dataRoomAccessValid;

  if (link.password_hash && !hasAccessCookie) {
    if (!password) {
      return NextResponse.json(
        {
          error: "Password required",
          code: "PASSWORD_REQUIRED",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
    const rateLimitResponse = await enforcePasswordRateLimit(
      supabase,
      linkId,
      publicLanguage,
    );
    if (rateLimitResponse) {
      return rateLimitResponse;
    }
    try {
      const passwordMatches = await bcrypt.compare(
        password,
        link.password_hash,
      );
      if (!passwordMatches) {
        return NextResponse.json(
          {
            error: "Incorrect password",
            code: "BAD_PASSWORD",
            public_language: publicLanguage,
          },
          { status: 401 },
        );
      }
      await releasePasswordCharge(supabase, linkId);
    } catch (err) {
      console.error("[Resolve Data Room Doc] Password compare failed", err);
      return NextResponse.json(
        {
          error: "Incorrect password",
          code: "BAD_PASSWORD",
          public_language: publicLanguage,
        },
        { status: 401 },
      );
    }
  }

  const now = new Date();
  const hasConsumedOpenOnceAccess = Boolean(
    link.open_once &&
    link.revoked_at &&
    hasValidAccessCookie(
      req,
      "data_room",
      dataRoomId,
      linkId,
      link.password_hash,
    ),
  );
  if (link.revoked_at && !hasConsumedOpenOnceAccess) {
    return NextResponse.json(
      {
        error: "Link revoked",
        code: "REVOKED",
        public_language: publicLanguage,
      },
      { status: 410 },
    );
  }
  if (link.expires_at && new Date(link.expires_at) < now) {
    return NextResponse.json(
      {
        error: "Link expired",
        code: "EXPIRED",
        public_language: publicLanguage,
      },
      { status: 410 },
    );
  }

  const { data: document, error: documentError } = await supabase
    .from("documents")
    .select(
      "id, title, file_type, num_pages, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id, folder_id",
    )
    .eq("id", documentId)
    .maybeSingle();

  if (documentError || !document || !documentBelongsToLink(link, document)) {
    return NextResponse.json(
      {
        error: "Document not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }

  const { data: dataRoom } = await supabase
    .from("data_rooms")
    .select("id, workspace_id, is_disabled")
    .eq("id", dataRoomId)
    .maybeSingle();

  if (!dataRoom || dataRoom.workspace_id !== link.workspace_id) {
    return NextResponse.json(
      {
        error: "Data room not found",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }
  if (dataRoom.is_disabled) {
    return NextResponse.json(
      {
        error: "Link unavailable",
        code: "ROOM_DISABLED",
        public_language: publicLanguage,
      },
      { status: 410 },
    );
  }

  const dataRoomVerifiedEmail = readVerifiedEmail(
    req,
    "data_room",
    dataRoomId,
    linkId,
  );
  const documentScopeVerifiedEmail = readVerifiedEmail(
    req,
    "document",
    documentId,
    linkId,
  );
  const requiresDataRoomScope = Boolean(link.data_room_id);
  const scopedVerifiedEmail = requiresDataRoomScope
    ? dataRoomVerifiedEmail
    : (documentScopeVerifiedEmail ?? dataRoomVerifiedEmail);
  const allowlistStatus = await fetchLinkAllowlistStatus(
    supabase,
    linkId,
    scopedVerifiedEmail,
  );
  const alcActive = await isLinkAlcActive(supabase, linkId);
  const normalizedScopedEmail =
    allowlistStatus.normalizedEmail ?? scopedVerifiedEmail ?? null;
  const verifiedEmail =
    normalizedScopedEmail ??
    dataRoomVerifiedEmail ??
    documentScopeVerifiedEmail ??
    null;
  const requiresVerifiedEmail = requiresVerifiedViewerEmail({
    emailVerification: link.email_verification,
    ndaGate: link.nda_gate,
    collectEmailForAnalytics: link.collect_email_for_analytics,
    dynamicWatermarkEmail: link.apply_watermark && link.dynamic_watermark_email,
    allowlistActive: allowlistStatus.isActive || alcActive,
  });

  if (requiresVerifiedEmail && !normalizedScopedEmail) {
    return NextResponse.json(
      {
        error: "Email verification required",
        code: "EMAIL_OTP_REQUIRED",
        public_language: publicLanguage,
      },
      { status: 401 },
    );
  }
  if (allowlistStatus.isActive && allowlistStatus.emailBlocked === true) {
    return NextResponse.json(
      {
        error: "Email not allowed",
        code: "EMAIL_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }
  if (
    !alcActive &&
    allowlistStatus.isActive &&
    allowlistStatus.emailAllowed === false
  ) {
    return NextResponse.json(
      {
        error: "Email not allowed",
        code: "EMAIL_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }

  const alcSeeds =
    alcActive && normalizedScopedEmail
      ? await fetchLinkAlcViewerSeeds(supabase, {
          linkId,
          workspaceId: link.workspace_id,
          viewerEmail: normalizedScopedEmail,
        }).catch((error) => {
          console.error("[Resolve Data Room Doc] Failed to evaluate ALC", {
            linkId,
            workspaceId: link.workspace_id,
            error,
          });
          return null;
        })
      : null;

  if (alcActive && (!alcSeeds || isAlcSeedEmpty(alcSeeds))) {
    return NextResponse.json(
      {
        error: "Access denied",
        code: "ALC_NOT_ALLOWED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }

  if (alcActive && alcSeeds) {
    // Folder rules are judged on the room's whole folder tree; a partial tree
    // would refuse files in folders past the first page.
    const alcFolders = await loadWholeLists(
      fetchAllRows((from, to) =>
        supabase
          .from("folders")
          .select("id, parent_folder_id")
          .eq("data_room_id", dataRoomId)
          .order("id", { ascending: true })
          .range(from, to),
      ),
      ROOM_LIST_FAILED_MESSAGE,
    );

    if (!alcFolders.ok) {
      console.error(
        "[Resolve Data Room Doc] Folders for ALC did not load in full",
        {
          linkId,
          dataRoomId,
          reason: alcFolders.error.reason,
          cause: alcFolders.error.cause,
        },
      );
      return NextResponse.json(
        { ...alcFolders.failure.body, public_language: publicLanguage },
        { status: alcFolders.failure.status },
      );
    }

    const { allowedDocumentIds } = filterDataRoomContentByAlc({
      folders: alcFolders.lists,
      documents: [
        {
          id: documentId,
          folder_id:
            (document as { folder_id?: string | null }).folder_id ?? null,
        },
      ],
      roomAllowed: alcSeeds.roomAllowed,
      allowedFolderSeedIds: alcSeeds.allowedFolderSeedIds,
      allowedDocumentSeedIds: alcSeeds.allowedDocumentSeedIds,
    });

    if (!allowedDocumentIds.has(documentId)) {
      return NextResponse.json(
        {
          error: "Access denied",
          code: "ALC_NOT_ALLOWED",
          public_language: publicLanguage,
        },
        { status: 403 },
      );
    }
  }

  if (link.nda_gate) {
    if (!dataRoomVerifiedEmail) {
      return buildNdaGateResponse(
        supabase,
        link,
        "Email verification required for NDA",
        "NDA_SIGN_REQUIRED",
        publicLanguage,
        dataRoomVerifiedEmail,
      );
    }
    const { data: sig } = await supabase
      .from("nda_signatures")
      .select("id, signed_pdf_path")
      .eq("link_id", linkId)
      .eq("email", dataRoomVerifiedEmail)
      .maybeSingle();
    if (!sig) {
      return buildNdaGateResponse(
        supabase,
        link,
        "NDA signature required",
        "NDA_SIGN_REQUIRED",
        publicLanguage,
        dataRoomVerifiedEmail,
      );
    }
    if (!sig.signed_pdf_path) {
      return buildNdaGateResponse(
        supabase,
        link,
        "Signed NDA is being prepared",
        "NDA_PDF_PENDING",
        publicLanguage,
        dataRoomVerifiedEmail,
      );
    }
  }

  const bandwidthLimitResponse = await enforceBandwidthLimit(
    link.workspace_id,
    publicLanguage,
  );
  if (bandwidthLimitResponse) {
    return bandwidthLimitResponse;
  }

  return {
    allowed: true,
    kind: "data_room_document",
    link,
    publicLanguage,
    host: hostCheck.context,
    verifiedEmail,
    documentId,
    dataRoomId,
    document,
    hasConsumedOpenOnceAccess,
  };
};
