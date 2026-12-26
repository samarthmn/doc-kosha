import { NextRequest, NextResponse } from "next/server";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { signCookie } from "@/server/cookieHelper";
import {
  LINK_ACCESS_COOKIE_TTL_SECONDS,
  signLinkAccessCookie,
} from "@/server/linkAccessCookie";
import { z } from "zod";
import { BRANDING_ASSETS_BUCKET_NAME } from "@/lib/constants";
import { mapWorkspaceSubscriptionRow } from "@/modules/billing/subscriptionMapper";
import { canRemoveBranding } from "@/modules/billing/entitlements";
import type { Tables } from "@/types/generated/supabase";
import {
  getAccessCookieKey,
  getVersionCookieKey,
  type PublicResourceType,
} from "@/server/cookieConstants";
import { presignGetObject } from "@/server/storage";
import type { PublicLanguage } from "@/modules/public-links/types";
import {
  fetchAllRows,
  loadWholeLists,
  ROOM_LIST_MAX_ROWS,
} from "@/lib/pagedQuery";
import {
  documentBelongsToLink,
  filterRoomLinkContent,
  type ResolveAccess,
  type ResolveDocumentAccess,
  type ResolveRoomAccess,
  type ResolveRoomDocumentAccess,
  type RouteGate,
} from "@/modules/public-links/server/accessDecision";

/** English answer for a room whose list could not load in full (V4). */
export const ROOM_LIST_FAILED_MESSAGE = "This room's files couldn't load.";

const ResolveRequestSchema = z
  .object({
    linkId: z.string().uuid(),
    documentId: z.string().uuid().optional(),
    dataRoomId: z.string().uuid().optional(),
    password: z.string().optional(),
  })
  .refine((value) => Boolean(value.documentId) || Boolean(value.dataRoomId), {
    message: "Provide at least one resource identifier",
    path: ["documentId"],
  });

type BrandingHeaderPayload = {
  company_name: string | null;
  website_url: string | null;
  logo_signed_url: string | null;
  logo_data_url?: string | null;
  domain: string | null;
  domain_verified: boolean;
  show_powered_by: boolean;
} | null;

type PublicLinkRow = Tables<"links">;

const buildResolvedLinkPayload = (
  link: PublicLinkRow,
  publicLanguage: PublicLanguage,
) => ({
  can_download: link.can_download,
  apply_watermark: link.apply_watermark,
  dynamic_watermark_variables: link.dynamic_watermark_variables,
  email_verification: link.email_verification,
  screenshot_protection: link.screenshot_protection,
  expires_at: link.expires_at,
  show_qas: link.show_qas,
  curated_qas: link.curated_qas,
  show_feedback: link.show_feedback,
  email_notify: link.email_notify,
  comments_enabled: Boolean(link.comments_enabled),
  nda_gate: link.nda_gate,
  nda_template_snapshot_html: link.nda_template_snapshot_html,
  public_language: publicLanguage,
});

const buildBrandingHeader = async (
  supabase: ReturnType<typeof createSupabaseServiceClient>,
  workspaceId: string,
  domainVerified: boolean,
  verifiedDomainHost: string | null,
): Promise<BrandingHeaderPayload> => {
  const { data: branding } = await supabase
    .from("branding")
    .select("company_name, website_url, logo_storage_path")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  let logoUrl: string | null = null;
  const logoPath =
    (branding as { logo_storage_path?: string | null } | null)
      ?.logo_storage_path || null;
  if (logoPath) {
    try {
      // Generate presigned URL using R2
      logoUrl = await presignGetObject({
        logicalBucket: BRANDING_ASSETS_BUCKET_NAME,
        path: logoPath,
        expiresInSeconds: 60 * 10,
      });
    } catch {
      logoUrl = null;
    }
  }

  const { data: subscriptionRow } = await supabase
    .from("workspace_subscriptions")
    .select("*")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  const subscription = mapWorkspaceSubscriptionRow(
    subscriptionRow as Tables<"workspace_subscriptions"> | null,
  );

  return {
    company_name:
      (branding as { company_name?: string | null } | null)?.company_name ??
      null,
    website_url:
      (branding as { website_url?: string | null } | null)?.website_url ?? null,
    logo_signed_url: logoUrl,
    domain: domainVerified ? verifiedDomainHost : null,
    domain_verified: domainVerified,
    // Stays core: white-label read — the !canRemoveBranding default keeps the powered-by badge.
    show_powered_by: !canRemoveBranding(subscription),
  };
};

const setAccessCookie = (
  response: NextResponse,
  resourceType: PublicResourceType,
  resourceId: string,
  linkId: string,
  passwordHash: string | null,
) => {
  const cookieName = getAccessCookieKey(resourceType, resourceId, linkId);
  const cookieValue = signLinkAccessCookie({
    resourceType,
    resourceId,
    linkId,
    passwordHash,
  });
  response.cookies.set(cookieName, cookieValue, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: LINK_ACCESS_COOKIE_TTL_SECONDS,
    path: "/",
  });
};

const setVersionCookie = (
  response: NextResponse,
  resourceType: PublicResourceType,
  resourceId: string,
  linkId: string,
  contentPath: string,
) => {
  const cookieName = getVersionCookieKey(resourceType, resourceId, linkId);
  const cookieValue = signCookie({
    contentPath,
    exp: Date.now() + 60 * 60 * 1000,
  });
  response.cookies.set(cookieName, cookieValue, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 60 * 60,
    path: "/",
  });
};

const consumeOpenOnceLink = async (
  supabase: ReturnType<typeof createSupabaseServiceClient>,
  link: Pick<Tables<"links">, "id" | "open_once">,
): Promise<boolean> => {
  if (!link.open_once) return true;
  const { data, error } = await supabase
    .from("links")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", link.id)
    .is("revoked_at", null)
    .select("id")
    .maybeSingle();
  if (error) {
    console.error("[Resolve API] Failed to consume open-once link", {
      linkId: link.id,
      error,
    });
    throw error;
  }
  return Boolean(data);
};

const openOnceAlreadyConsumedResponse = (
  publicLanguage: PublicLanguage,
): NextResponse =>
  NextResponse.json(
    {
      error: "Link revoked",
      code: "REVOKED",
      public_language: publicLanguage,
    },
    { status: 410 },
  );

export type ResolveGateInput = {
  req: NextRequest;
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
  password?: string;
};

/** What a resolve answer is built from, on either path. */
export type ResolveGateAccess = { allowed: true } & ResolveAccess;

export type ResolveGate = RouteGate<ResolveGateInput, ResolveGateAccess>;

type ServeArgs = {
  supabase: ReturnType<typeof createSupabaseServiceClient>;
  linkId: string;
  password?: string;
};

/** `POST /api/public/links/resolve` with the gate stage of either path. */
export const handleResolve = async (
  req: NextRequest,
  gate: ResolveGate,
): Promise<Response> => {
  try {
    const body = await req.json();
    const parsed = ResolveRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    const { linkId, documentId, dataRoomId, password } = parsed.data;
    return resolveWithGate(gate, {
      req,
      linkId,
      documentId,
      dataRoomId,
      password,
    });
  } catch (err) {
    console.error("[Resolve API] Error:", err);
    return NextResponse.json(
      { error: "Internal server error", code: "UNKNOWN" },
      { status: 500 },
    );
  }
};

const resolveWithGate = async (
  gate: ResolveGate,
  input: Omit<ResolveGateInput, "supabase">,
): Promise<Response> => {
  const supabase = createSupabaseServiceClient();
  const access = await gate({ ...input, supabase });
  if (access instanceof Response) return access;
  const args: ServeArgs = {
    supabase,
    linkId: input.linkId,
    password: input.password,
  };
  if (access.kind === "data_room_document") {
    return serveDataRoomDocument(access, args);
  }
  if (access.kind === "document") {
    return serveDocument(access, args);
  }
  return serveDataRoom(access, args);
};

const serveDocument = async (
  {
    link,
    publicLanguage,
    host: { domainVerified, verifiedDomainHost },
    verifiedEmail,
    documentId,
    passwordMatches,
  }: ResolveDocumentAccess,
  { supabase, linkId, password }: ServeArgs,
): Promise<NextResponse> => {
  const resourceType: PublicResourceType = "document";

  const { data: resolved, error: rpcError } = await supabase.rpc(
    "resolve_public_link",
    {
      document_id: documentId,
      link_id: linkId,
      email: verifiedEmail || "",
      password: password || "",
      accept_nda: false,
    },
  );

  if (rpcError) {
    const code = (rpcError.code || "").toUpperCase();

    if (code === "42883" && passwordMatches) {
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

      const { data: doc, error: docError } = await supabase
        .from("documents")
        .select(
          "id, title, file_type, num_pages, storage_path, converted_storage_path, conversion_status, workspace_id, data_room_id",
        )
        .eq("id", documentId)
        .maybeSingle();
      if (docError || !doc || !documentBelongsToLink(link, doc)) {
        return NextResponse.json(
          { error: "Document not found", code: "NOT_FOUND" },
          { status: 404 },
        );
      }

      const { data: workspace, error: workspaceError } = await supabase
        .from("workspaces")
        .select("name")
        .eq("id", doc.workspace_id)
        .maybeSingle();
      if (workspaceError) {
        console.error("[Resolve API] Workspace lookup failed", workspaceError);
      }

      const brandingHeader = await buildBrandingHeader(
        supabase,
        link.workspace_id,
        domainVerified,
        verifiedDomainHost,
      );

      const manualResponse = NextResponse.json({
        link: buildResolvedLinkPayload(link, publicLanguage),
        document: {
          id: doc.id,
          title: doc.title,
          file_type: doc.file_type,
          num_pages: doc.num_pages,
          storage_path: doc.storage_path,
          converted_storage_path: doc.converted_storage_path,
          conversion_status: doc.conversion_status,
        },
        workspace_name: workspace?.name || "",
        workspace_id: link.workspace_id,
        verified_email: verifiedEmail,
        branding_header: brandingHeader,
        public_language: publicLanguage,
      });

      setAccessCookie(
        manualResponse,
        resourceType,
        documentId,
        linkId,
        link.password_hash,
      );
      if (doc.storage_path) {
        setVersionCookie(
          manualResponse,
          "document",
          documentId,
          linkId,
          doc.storage_path,
        );
      }
      if (!(await consumeOpenOnceLink(supabase, link))) {
        return openOnceAlreadyConsumedResponse(publicLanguage);
      }
      return manualResponse;
    }

    if (code === "PGRST102") {
      return NextResponse.json(
        {
          error: "Link not found",
          code: "NOT_FOUND",
          public_language: publicLanguage,
        },
        { status: 404 },
      );
    }
    if (code === "P0001") {
      const { data: currentLink, error: currentLinkError } = await supabase
        .from("links")
        .select("id,document_id,revoked_at,expires_at")
        .eq("id", linkId)
        .maybeSingle();

      if (currentLinkError) {
        console.error(
          "[Resolve API] Failed to classify structured link state",
          currentLinkError,
        );
      } else if (!currentLink || currentLink.document_id !== documentId) {
        return NextResponse.json(
          {
            error: "Link not found",
            code: "NOT_FOUND",
            public_language: publicLanguage,
          },
          { status: 404 },
        );
      } else if (currentLink.revoked_at) {
        return NextResponse.json(
          {
            error: "Link revoked",
            code: "REVOKED",
            public_language: publicLanguage,
          },
          { status: 410 },
        );
      } else if (
        currentLink.expires_at &&
        new Date(currentLink.expires_at) < new Date()
      ) {
        return NextResponse.json(
          {
            error: "Link expired",
            code: "EXPIRED",
            public_language: publicLanguage,
          },
          { status: 410 },
        );
      } else {
        const { data: currentDocument, error: currentDocumentError } =
          await supabase
            .from("documents")
            .select("id, workspace_id, data_room_id")
            .eq("id", documentId)
            .maybeSingle();
        if (currentDocumentError) {
          console.error(
            "[Resolve API] Failed to classify structured document state",
            currentDocumentError,
          );
        } else if (!currentDocument) {
          return NextResponse.json(
            {
              error: "Document not found",
              code: "NOT_FOUND",
              public_language: publicLanguage,
            },
            { status: 404 },
          );
        } else if (!documentBelongsToLink(link, currentDocument)) {
          return NextResponse.json(
            {
              error: "Link not found",
              code: "NOT_FOUND",
              public_language: publicLanguage,
            },
            { status: 404 },
          );
        }
      }
    }
    if (code === "22P02" || code === "22023") {
      return NextResponse.json(
        {
          error: "Invalid request",
          code: "INVALID_INPUT",
          public_language: publicLanguage,
        },
        { status: 400 },
      );
    }
    console.error("[Resolve API] Unhandled RPC error", rpcError);
    return NextResponse.json(
      {
        error: "Resolution failed",
        code: "UNKNOWN",
        public_language: publicLanguage,
      },
      { status: 500 },
    );
  }

  if (!resolved || (Array.isArray(resolved) && resolved.length === 0)) {
    return NextResponse.json(
      {
        error: "Link unavailable",
        code: "NOT_FOUND",
        public_language: publicLanguage,
      },
      { status: 404 },
    );
  }

  const row = Array.isArray(resolved) ? resolved[0] : resolved;
  const brandingHeader = await buildBrandingHeader(
    supabase,
    link.workspace_id,
    domainVerified,
    verifiedDomainHost,
  );

  const ndaGate =
    (row as { nda_gate?: boolean }).nda_gate ?? link.nda_gate ?? false;

  const response = NextResponse.json({
    link: {
      ...buildResolvedLinkPayload(link, publicLanguage),
      can_download: row.can_download,
      apply_watermark: row.apply_watermark,
      dynamic_watermark_variables: row.dynamic_watermark_variables,
      email_verification: row.email_verification,
      screenshot_protection: row.screenshot_protection,
      expires_at: row.expires_at,
      show_qas: row.show_qas,
      curated_qas: row.curated_qas,
      show_feedback: row.show_feedback,
      email_notify: row.email_notify,
      comments_enabled:
        (row as { comments_enabled?: boolean }).comments_enabled ??
        Boolean(link.comments_enabled),
      nda_gate: ndaGate,
      nda_template_snapshot_html: link.nda_template_snapshot_html,
    },
    document: {
      id: row.doc_id,
      title: row.title,
      file_type: row.file_type,
      num_pages: row.num_pages,
      storage_path: row.storage_path,
      converted_storage_path: row.converted_storage_path,
      conversion_status: row.conversion_status,
    },
    workspace_name: row.workspace_name,
    workspace_id: link.workspace_id,
    verified_email: verifiedEmail,
    branding_header: brandingHeader,
    public_language: publicLanguage,
  });

  setAccessCookie(
    response,
    resourceType,
    documentId,
    linkId,
    link.password_hash,
  );
  if (row.storage_path) {
    setVersionCookie(
      response,
      "document",
      documentId,
      linkId,
      row.storage_path,
    );
  }
  if (!(await consumeOpenOnceLink(supabase, link))) {
    return openOnceAlreadyConsumedResponse(publicLanguage);
  }
  return response;
};

const serveDataRoom = async (
  {
    link,
    publicLanguage,
    host: { domainVerified, verifiedDomainHost },
    verifiedEmail,
    dataRoomId: resolvedDataRoomId,
    room,
    permissions,
  }: ResolveRoomAccess,
  { supabase, linkId }: ServeArgs,
): Promise<NextResponse> => {
  const resourceType: PublicResourceType = "data_room";

  const [
    roomLists,
    { data: workspace, error: workspaceError },
    brandingHeader,
  ] = await Promise.all([
    // Rooms past the background ZIP's 20,000-file ceiling still open.
    loadWholeLists(
      Promise.all([
        fetchAllRows(
          (from, to) =>
            supabase
              .from("folders")
              .select("id, name, parent_folder_id")
              .eq("data_room_id", resolvedDataRoomId)
              .order("id", { ascending: true })
              .range(from, to),
          { maxRows: ROOM_LIST_MAX_ROWS },
        ),
        fetchAllRows(
          (from, to) =>
            supabase
              .from("documents")
              .select("id, title, file_type, size_bytes, folder_id")
              .eq("data_room_id", resolvedDataRoomId)
              .eq("workspace_id", link.workspace_id)
              .order("id", { ascending: true })
              .range(from, to),
          { maxRows: ROOM_LIST_MAX_ROWS },
        ),
      ]),
      ROOM_LIST_FAILED_MESSAGE,
    ),
    supabase
      .from("workspaces")
      .select("name")
      .eq("id", room.workspace_id)
      .maybeSingle(),
    buildBrandingHeader(
      supabase,
      link.workspace_id,
      domainVerified,
      verifiedDomainHost,
    ),
  ]);

  if (workspaceError) {
    console.error(
      "[Resolve Data Room] Workspace lookup failed",
      workspaceError,
    );
  }

  // A partial room is never shown: the viewer gets an error and a retry, and
  // an open-once link is not spent on it.
  if (!roomLists.ok) {
    console.error("[Resolve Data Room] Room list did not load in full", {
      linkId,
      reason: roomLists.error.reason,
      cause: roomLists.error.cause,
    });
    return NextResponse.json(
      { ...roomLists.failure.body, public_language: publicLanguage },
      { status: roomLists.failure.status },
    );
  }

  const [effectiveFolders, effectiveDocuments] = roomLists.lists;

  const { folders: filteredFolders, documents: filteredDocuments } =
    filterRoomLinkContent({
      permissions,
      folders: effectiveFolders,
      documents: effectiveDocuments,
    });

  const response = NextResponse.json({
    link: buildResolvedLinkPayload(link, publicLanguage),
    room: {
      id: room.id,
      name: room.name,
      description: room.description,
      status: null,
      workspace_id: room.workspace_id,
      created_at: room.created_at,
      updated_at: null,
    },
    folders:
      filteredFolders?.map((folder) => ({
        ...folder,
        updated_at: null,
      })) ?? [],
    documents: filteredDocuments ?? [],
    workspace_name: workspace?.name || "",
    workspace_id: link.workspace_id,
    verified_email: verifiedEmail,
    branding_header: brandingHeader,
    public_language: publicLanguage,
  });

  setAccessCookie(
    response,
    resourceType,
    resolvedDataRoomId,
    linkId,
    link.password_hash,
  );
  if (!(await consumeOpenOnceLink(supabase, link))) {
    return openOnceAlreadyConsumedResponse(publicLanguage);
  }
  return response;
};

const serveDataRoomDocument = async (
  {
    link,
    publicLanguage,
    host: { domainVerified, verifiedDomainHost },
    verifiedEmail,
    documentId,
    dataRoomId,
    document,
    hasConsumedOpenOnceAccess,
  }: ResolveRoomDocumentAccess,
  { supabase, linkId }: ServeArgs,
): Promise<NextResponse> => {
  const { data: workspace, error: workspaceError } = await supabase
    .from("workspaces")
    .select("name")
    .eq("id", link.workspace_id)
    .maybeSingle();
  if (workspaceError) {
    console.error(
      "[Resolve Data Room Doc] Workspace lookup failed",
      workspaceError,
    );
  }

  const brandingHeader = await buildBrandingHeader(
    supabase,
    link.workspace_id,
    domainVerified,
    verifiedDomainHost,
  );

  const response = NextResponse.json({
    link: buildResolvedLinkPayload(link, publicLanguage),
    document: {
      id: document.id,
      title: document.title,
      file_type: document.file_type,
      num_pages: document.num_pages,
      storage_path: document.storage_path,
      converted_storage_path: document.converted_storage_path,
      conversion_status: document.conversion_status,
    },
    workspace_name: workspace?.name || "",
    workspace_id: link.workspace_id,
    verified_email: verifiedEmail,
    branding_header: brandingHeader,
    public_language: publicLanguage,
  });

  setAccessCookie(response, "document", documentId, linkId, link.password_hash);
  setAccessCookie(
    response,
    "data_room",
    dataRoomId,
    linkId,
    link.password_hash,
  );
  if (document.storage_path) {
    setVersionCookie(
      response,
      "document",
      documentId,
      linkId,
      document.storage_path,
    );
  }
  if (
    !hasConsumedOpenOnceAccess &&
    !(await consumeOpenOnceLink(supabase, link))
  ) {
    return openOnceAlreadyConsumedResponse(publicLanguage);
  }
  return response;
};
