import "server-only";

import type {
  ExtensionAnalyticsService,
  ExtensionAuditHost,
  ExtensionBillingHost,
  ExtensionCoreServices,
  ExtensionDocumentsService,
  ExtensionFeatureAccess,
  ExtensionFeaturesHost,
  ExtensionFoldersService,
  ExtensionInventoryService,
  ExtensionJobsHost,
  ExtensionLinkAccessService,
  ExtensionLinksService,
  ExtensionPageImagesService,
  ExtensionRateLimitDecision,
  ExtensionRateLimitHost,
  ExtensionRedactionService,
  ExtensionRoomsService,
  ExtensionTextService,
  ServiceFailure,
} from "@dockosha/extension-api";

/**
 * The version-2 host members: Core services, jobs, rate limits, audit rows
 * and billing, lent to the add-on.
 *
 * Every member here is still a fail-closed stub: services answer
 * `503 SERVICE_UNAVAILABLE`, feature access answers all false and the rate
 * limiter refuses. Nothing is exposed until the wiring step replaces each
 * factory below with one that calls the real Core service. Swap them one at
 * a time; `createExtensionHostServices` assembles whatever is here.
 *
 * `addonId` is passed to every factory so a real service can name the
 * add-on in its logs and keep its rate-limit buckets and job types apart.
 */

export const EXTENSION_SERVICE_UNAVAILABLE_CODE = "SERVICE_UNAVAILABLE";

/** The answer of a service that is not wired yet. */
export const extensionServiceUnavailable = (): ServiceFailure => ({
  ok: false,
  status: 503,
  code: EXTENSION_SERVICE_UNAVAILABLE_CODE,
  message: "This service is not available in this version of the app.",
});

// Accepts any caller and input, so one stub fits every operation's type.
const unavailable = async (..._args: unknown[]): Promise<ServiceFailure> =>
  extensionServiceUnavailable();

const NO_FEATURE_ACCESS: ExtensionFeatureAccess = Object.freeze({
  eligible: false,
  installed: false,
  enabled: false,
  allowed: false,
});

// --- Paid features ---------------------------------------------------------

/** Stub: all false. Wire to the paid-feature access decision (item 5). */
export const createExtensionFeaturesHost = (
  _addonId: string,
): ExtensionFeaturesHost => ({
  access: async () => ({ ...NO_FEATURE_ACCESS }),
});

// --- Core services ---------------------------------------------------------

/** Stub. Wire to the room service with a caller (items 1, 2). */
export const createExtensionRoomsService = (
  _addonId: string,
): ExtensionRoomsService => ({
  list: unavailable,
  get: unavailable,
  create: unavailable,
  update: unavailable,
  tree: unavailable,
});

/** Stub. Wire to `src/modules/documents/server/organize.ts` (item 2). */
export const createExtensionFoldersService = (
  _addonId: string,
): ExtensionFoldersService => ({
  create: unavailable,
  rename: unavailable,
  move: unavailable,
});

/** Stub. Wire to the document services and `finishUpload` (item 2). */
export const createExtensionDocumentsService = (
  _addonId: string,
): ExtensionDocumentsService => ({
  list: unavailable,
  get: unavailable,
  rename: unavailable,
  move: unavailable,
  versions: unavailable,
  content: unavailable,
  startUpload: unavailable,
  finishUpload: unavailable,
});

/** Stub. Wire to `src/modules/public-links/server/linkService.ts` (item 3). */
export const createExtensionLinksService = (
  _addonId: string,
): ExtensionLinksService => ({
  list: unavailable,
  get: unavailable,
  create: unavailable,
  update: unavailable,
  disable: unavailable,
});

/** Stub. Wire to `src/modules/public-links/server/linkAccessService.ts` (item 4). */
export const createExtensionLinkAccessService = (
  _addonId: string,
): ExtensionLinkAccessService => ({
  get: unavailable,
  grant: unavailable,
  revoke: unavailable,
});

/** Stub. Wire to `src/modules/advanced-analytics/server/analyticsRead.ts` (item 12). */
export const createExtensionAnalyticsService = (
  _addonId: string,
): ExtensionAnalyticsService => ({
  room: unavailable,
  document: unavailable,
  visitors: unavailable,
  pages: unavailable,
  downloads: unavailable,
});

/** Stub. Wire to `src/modules/documents/server/pageText.ts` (item 16). */
export const createExtensionTextService = (
  _addonId: string,
): ExtensionTextService => ({
  pageText: unavailable,
});

/** Stub. Wire to `src/modules/documents/server/pageImages.ts` (item 17). */
export const createExtensionPageImagesService = (
  _addonId: string,
): ExtensionPageImagesService => ({
  manifest: unavailable,
  image: unavailable,
});

/** Stub. Wire to `src/modules/data-rooms/server/roomInventory.ts` (item 19). */
export const createExtensionInventoryService = (
  _addonId: string,
): ExtensionInventoryService => ({
  start: unavailable,
  read: unavailable,
});

/** Stub. Wire to `src/modules/documents/server/redactionSuggestions.ts` (item 21). */
export const createExtensionRedactionService = (
  _addonId: string,
): ExtensionRedactionService => ({
  submitSuggestions: unavailable,
});

export const createExtensionCoreServices = (
  addonId: string,
): ExtensionCoreServices => ({
  rooms: createExtensionRoomsService(addonId),
  folders: createExtensionFoldersService(addonId),
  documents: createExtensionDocumentsService(addonId),
  links: createExtensionLinksService(addonId),
  linkAccess: createExtensionLinkAccessService(addonId),
  analytics: createExtensionAnalyticsService(addonId),
  text: createExtensionTextService(addonId),
  pageImages: createExtensionPageImagesService(addonId),
  inventory: createExtensionInventoryService(addonId),
  redaction: createExtensionRedactionService(addonId),
});

// --- Jobs, rate limits, audit, billing -------------------------------------

/** Stub. Wire to `src/server/jobs` enqueue, status and cancel (item 20). */
export const createExtensionJobsHost = (
  _addonId: string,
): ExtensionJobsHost => ({
  enqueue: unavailable,
  get: unavailable,
  cancel: unavailable,
});

/**
 * Stub: every call is refused. Wire to `consumeRateLimit` in
 * `src/server/rateLimit.ts`, with the bucket prefixed by the add-on id.
 */
export const createExtensionRateLimitHost = (
  _addonId: string,
): ExtensionRateLimitHost => ({
  consume: async (input): Promise<ExtensionRateLimitDecision> => {
    const windowSeconds =
      Number.isFinite(input.windowSeconds) && input.windowSeconds > 0
        ? input.windowSeconds
        : 60;
    const windowMs = windowSeconds * 1_000;
    const now = Date.now();
    const resetAtMs = (Math.floor(now / windowMs) + 1) * windowMs;
    return {
      allowed: false,
      count: null,
      limit: input.limit,
      remaining: 0,
      resetAt: new Date(resetAtMs).toISOString(),
      retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1_000)),
    };
  },
});

/**
 * Stub. Wire to `recordServerAuditEvent` in `src/server/audit.ts`, after the
 * caller's access to the workspace is checked (item 1 helpers).
 */
export const createExtensionAuditHost = (
  _addonId: string,
): ExtensionAuditHost => ({
  record: unavailable,
});

/** Stub. Wire to the billing module and the one-time checkout (item 28). */
export const createExtensionBillingHost = (
  _addonId: string,
): ExtensionBillingHost => ({
  workspaceBilling: unavailable,
  createOneTimeCheckout: unavailable,
});

export type ExtensionHostServices = {
  readonly features: ExtensionFeaturesHost;
  readonly services: ExtensionCoreServices;
  readonly jobs: ExtensionJobsHost;
  readonly rateLimit: ExtensionRateLimitHost;
  readonly audit: ExtensionAuditHost;
  readonly billing: ExtensionBillingHost;
};

/** Every version-2 host member, for `createExtensionBackgroundHost`. */
export const createExtensionHostServices = (
  addonId: string,
): ExtensionHostServices => ({
  features: createExtensionFeaturesHost(addonId),
  services: createExtensionCoreServices(addonId),
  jobs: createExtensionJobsHost(addonId),
  rateLimit: createExtensionRateLimitHost(addonId),
  audit: createExtensionAuditHost(addonId),
  billing: createExtensionBillingHost(addonId),
});
