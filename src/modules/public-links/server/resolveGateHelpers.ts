import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { mapWorkspaceSubscriptionRow } from "@/modules/billing/subscriptionMapper";
import { canUseCustomDomain } from "@/modules/custom-domains/entitlements";
import type { Tables } from "@/types/generated/supabase";
import { evaluateWorkspaceBandwidthLimit } from "@/server/workspaceUsage";
import type { PublicLanguage } from "@/modules/public-links/types";
import { consumeRateLimit } from "@/server/rateLimit";
import { resolveTrustedRequestHost } from "@/server/trustedCountryResolver";
import type { HostContext, ServiceClient } from "./accessDecisionTypes";

/**
 * The gate helpers of `POST /api/public/links/resolve`, moved here unchanged
 * so the legacy path and the shared access decision answer alike.
 */

type HostCheck =
  { ok: true; context: HostContext } | { ok: false; response: NextResponse };

const canWorkspaceUseCustomDomains = async (
  supabase: ServiceClient,
  workspaceId: string,
): Promise<boolean> => {
  const { data, error } = await supabase
    .from("workspace_subscriptions")
    .select("*")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) {
    console.error("[Resolve API] subscription lookup failed", error);
    return false;
  }
  const subscription = mapWorkspaceSubscriptionRow(
    data as Tables<"workspace_subscriptions"> | null,
  );
  return canUseCustomDomain(subscription);
};

export const enforceBandwidthLimit = async (
  workspaceId: string,
  publicLanguage?: PublicLanguage,
): Promise<NextResponse | null> => {
  const bandwidthEvaluation = await evaluateWorkspaceBandwidthLimit(
    workspaceId,
    0,
  );
  if (bandwidthEvaluation.shouldBlock) {
    return NextResponse.json(
      {
        error: "Bandwidth limit reached",
        code: "BANDWIDTH_LIMIT_REACHED",
        public_language: publicLanguage,
      },
      { status: 403 },
    );
  }
  return null;
};

const PASSWORD_FAILURE_BUCKET = "link_password";
const PASSWORD_FAILURE_LIMIT = 150;
const PASSWORD_FAILURE_WINDOW_SECONDS = 600;

const badPasswordResponse = (publicLanguage: PublicLanguage): NextResponse =>
  NextResponse.json(
    {
      error: "Incorrect password",
      code: "BAD_PASSWORD",
      public_language: publicLanguage,
    },
    { status: 401 },
  );

/**
 * Bound password guessing on a link without locking out its audience.
 *
 * ONE bucket, per link, sized so a whole dealroom fumbling its password never
 * reaches it — blocking here effectively only happens under attack.
 *
 * A per-viewer bucket was tried and removed: every candidate key is a cookie
 * (dk_acc_*, dk_ev_*, dk_dv_*) that is only issued AFTER access is granted,
 * and the password gate runs before all of them — so every first-time viewer
 * shared one "anonymous" bucket and eleven mistyped passwords locked out the
 * other thirty-nine recipients. Keying per viewer needs a nonce cookie minted
 * on the PASSWORD_REQUIRED response; until that exists, one honest per-link
 * budget is safer than a per-viewer one that silently isn't.
 *
 * The charge is atomic and pre-bcrypt (a check-then-charge pre-read lets N
 * concurrent attempts clear the same stale count), released when the password
 * proves correct so legitimate viewers consume nothing on net, and released
 * again when the request is refused so a blocked window cannot ratchet
 * upward forever.
 */
export const enforcePasswordRateLimit = async (
  supabase: ServiceClient,
  linkId: string,
  publicLanguage: PublicLanguage,
): Promise<NextResponse | null> => {
  const decision = await consumeRateLimit(supabase, {
    bucket: PASSWORD_FAILURE_BUCKET,
    identifier: linkId,
    limit: PASSWORD_FAILURE_LIMIT,
    windowSeconds: PASSWORD_FAILURE_WINDOW_SECONDS,
  });
  if (decision.allowed) return null;
  await releasePasswordCharge(supabase, linkId);
  return badPasswordResponse(publicLanguage);
};

/** Give back the budget an attempt consumed (correct password, or refused). */
export const releasePasswordCharge = async (
  supabase: ServiceClient,
  linkId: string,
): Promise<void> => {
  await consumeRateLimit(supabase, {
    bucket: PASSWORD_FAILURE_BUCKET,
    identifier: linkId,
    limit: PASSWORD_FAILURE_LIMIT,
    windowSeconds: PASSWORD_FAILURE_WINDOW_SECONDS,
    increment: -1,
  });
};

const fetchWorkspaceName = async (
  supabase: ServiceClient,
  workspaceId: string,
): Promise<string> => {
  const { data, error } = await supabase
    .from("workspaces")
    .select("name")
    .eq("id", workspaceId)
    .maybeSingle();
  if (error) {
    console.error("[Resolve API] Workspace lookup failed", error);
  }
  return data?.name || "";
};

/**
 * The NDA gate answer. `coveredName` (the document's title or the room's
 * name, as the signed PDF will print it) goes out as `covered_name` only
 * when the caller passes one: the shared path does so once the email is
 * verified and every other check passes; the legacy path never does.
 */
export const buildNdaGateResponse = async (
  supabase: ServiceClient,
  link: Pick<Tables<"links">, "workspace_id" | "nda_template_snapshot_html">,
  message: string,
  code: "NDA_SIGN_REQUIRED" | "NDA_PDF_PENDING" = "NDA_SIGN_REQUIRED",
  publicLanguage?: PublicLanguage,
  verifiedEmail?: string | null,
  coveredName?: string | null,
): Promise<NextResponse> => {
  const workspaceName = await fetchWorkspaceName(supabase, link.workspace_id);
  return NextResponse.json(
    {
      error: message,
      code,
      workspace_name: workspaceName,
      workspace_id: link.workspace_id,
      verified_email: verifiedEmail ?? null,
      nda_template_snapshot_html: link.nda_template_snapshot_html ?? null,
      public_language: publicLanguage,
      ...(coveredName ? { covered_name: coveredName } : {}),
    },
    { status: 403 },
  );
};

export const ensureHostAccess = async (
  req: NextRequest,
  supabase: ServiceClient,
  workspaceId: string,
  publicLanguage?: PublicLanguage,
): Promise<HostCheck> => {
  const host = resolveTrustedRequestHost(
    req.headers,
    process.env.CLOUDFLARE_WORKER_ORIGIN_SECRET,
  );

  if (host === null) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Invalid host",
          code: "INVALID_HOST",
          public_language: publicLanguage,
        },
        { status: 400 },
      ),
    };
  }

  // Check if this is a local development host
  const isLocalBase =
    host === "localhost" || host === "127.0.0.1" || host === "::1";
  const isLocalSubdomain =
    host.endsWith(".localhost") || host.endsWith(".127.0.0.1");

  // Get the app's configured host info
  const { envHost, rootFromEnv } = (() => {
    try {
      const raw = process.env.NEXT_PUBLIC_APP_URL || "";
      const u = new URL(raw);
      const h = u.hostname.toLowerCase();
      const parts = h.split(".");
      const root = parts.length >= 2 ? parts.slice(-2).join(".") : h;
      return { envHost: h, rootFromEnv: root };
    } catch {
      return { envHost: "dockosha.com", rootFromEnv: "dockosha.com" };
    }
  })();

  // Define the set of "base" hosts that are always allowed
  const baseHosts = new Set<string>([
    rootFromEnv,
    envHost,
    `www.${rootFromEnv}`,
    `staging.${rootFromEnv}`,
  ]);
  const isBaseHost = baseHosts.has(host);

  let domainVerified = false;
  let verifiedDomainHost: string | null = null;

  // Case 1: Local development - always allow
  if (isLocalBase || isLocalSubdomain) {
    return {
      ok: true,
      context: { domainVerified: false, verifiedDomainHost: null },
    };
  }

  // Case 2: Base/default hosts - always allow
  if (isBaseHost) {
    return {
      ok: true,
      context: { domainVerified: false, verifiedDomainHost: null },
    };
  }

  // Case 3: Check if this is a verified custom domain for this workspace
  // Read the configured verified-domain row for this workspace.
  // Look up the domain by exact hostname match
  const { data: domainRow } = await supabase
    .from("custom_domains")
    .select("id, workspace_id, domain, status")
    .eq("domain", host)
    .eq("status", "verified")
    .maybeSingle();

  if (!domainRow) {
    // Not a recognized custom domain
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Invalid host",
          code: "INVALID_HOST",
          public_language: publicLanguage,
        },
        { status: 400 },
      ),
    };
  }

  // Verify this domain belongs to the workspace of the requested resource
  if (domainRow.workspace_id !== workspaceId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Domain mismatch",
          code: "INVALID_DOMAIN",
          public_language: publicLanguage,
        },
        { status: 404 },
      ),
    };
  }

  // Check if this domain is the active custom domain for the workspace
  const { data: ws, error: wsError } = await supabase
    .from("workspaces")
    .select("active_custom_domain_id")
    .eq("id", workspaceId)
    .maybeSingle();

  if (wsError) {
    console.error("[Resolve API] Workspace lookup failed", wsError);
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Workspace lookup failed",
          code: "WORKSPACE_LOOKUP_FAILED",
          public_language: publicLanguage,
        },
        { status: 500 },
      ),
    };
  }

  const activeId =
    (ws as { active_custom_domain_id?: string | null } | null)
      ?.active_custom_domain_id || null;

  if (!activeId || activeId !== domainRow.id) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Inactive domain",
          code: "INVALID_DOMAIN",
          public_language: publicLanguage,
        },
        { status: 404 },
      ),
    };
  }

  // Check if workspace is entitled to use custom domains
  const customDomainsEnabled = await canWorkspaceUseCustomDomains(
    supabase,
    workspaceId,
  );
  if (!customDomainsEnabled) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Custom domains not enabled",
          code: "INVALID_DOMAIN",
          public_language: publicLanguage,
        },
        { status: 404 },
      ),
    };
  }

  // Custom domain is valid
  domainVerified = true;
  verifiedDomainHost = domainRow.domain;

  return {
    ok: true,
    context: { domainVerified, verifiedDomainHost },
  };
};

export { hasValidAccessCookie, readVerifiedEmail } from "./accessGates";
