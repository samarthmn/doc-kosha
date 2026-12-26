import "server-only";

import type {
  ExtensionAnalyticsService,
  ExtensionAnalyticsVisitsService,
  ExtensionAuditHost,
  ExtensionBillingHost,
  ExtensionCoreServices,
  ExtensionDocumentVersionsHost,
  ExtensionDocumentsService,
  ExtensionFeatureAccess,
  ExtensionFeaturesHost,
  ExtensionFoldersService,
  ExtensionHookPayloads,
  ExtensionHookPoint,
  ExtensionInventoryService,
  ExtensionJobsHost,
  ExtensionLinkAccessService,
  ExtensionLinksService,
  ExtensionPageImagesManifest,
  ExtensionPageImagesService,
  ExtensionPagePictureService,
  ExtensionPageTextInput,
  ExtensionRateLimitDecision,
  ExtensionRateLimitHost,
  ExtensionRateLimitInput,
  ExtensionRedactionService,
  ExtensionRight,
  ExtensionRightsService,
  ExtensionRoomsService,
  ExtensionTextService,
  ExtensionWorkspaceBilling,
  ServiceCaller,
  ServiceFailure,
  ServiceResult,
} from "@dockosha/extension-api";
import { after } from "next/server";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { recordServerAuditEvent } from "@/server/audit";
import { processLogger } from "@/server/processLogger";
import { computeWindowStart } from "@/server/rateLimit";
import {
  callerAuditActor,
  callerAuditActorDisplay,
  callerHasPermission,
  readCallerPermission,
  parseServiceCaller,
  type CallerPermission,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
} from "@/server/serviceCaller";
import type { PageImageManifest } from "@/modules/documents/server/pageImages";
import type { ExtensionEnqueueJobInput } from "@/server/jobs/access";
import type { Json } from "@/types/generated/supabase";

/**
 * The host members since version 2: Core services, jobs, rate limits, audit
 * rows, document versions and billing, lent to the add-on.
 *
 * Each member hands the call to the Core service that owns it and adds no
 * rules of its own beyond adapting argument shapes. Core checks the caller's
 * current rights inside each service, so the add-on can only narrow what a
 * member may do. Hooks a service returns as an event (`dataRoom.created`,
 * `link.disabled`, `access.changed`) are run here, after the answer.
 *
 * The host's own pieces are the rate limiter (Core's
 * `record_rate_limit_attempt`, with the add-on's buckets kept apart), the
 * audit writer's guard (an add-on cannot write Core's actions) and the
 * membership check in front of the audit writer and the billing status.
 * Three members take no caller (`audit.recordForWorkspace`,
 * `billing.readForWorkspace`, `documentVersions.current`): they serve work no
 * member asked for, and none of them gives access to a file.
 *
 * Every member fails closed: a thrown error is logged and answers
 * `500 SERVER_ERROR`; feature access answers all false; the rate limiter
 * refuses.
 *
 * Core modules are loaded on first use. That keeps the add-on seam light for
 * code that only looks up the manifest, and it avoids import cycles: several
 * of these modules import `src/extensions/server.ts` themselves.
 */

export const EXTENSION_SERVICE_UNAVAILABLE_CODE = "SERVICE_UNAVAILABLE";

/** The answer of a service that is not wired yet. */
export const extensionServiceUnavailable = (): ServiceFailure => ({
  ok: false,
  status: 503,
  code: EXTENSION_SERVICE_UNAVAILABLE_CODE,
  message: "This service is not available in this version of the app.",
});

const NO_FEATURE_ACCESS: ExtensionFeatureAccess = Object.freeze({
  eligible: false,
  installed: false,
  enabled: false,
  allowed: false,
});

// --- Core modules, loaded on first use -------------------------------------

const load = {
  featureAccess: () => import("@/modules/billing/server/featureAccess"),
  rooms: () => import("@/modules/data-rooms/server/roomService"),
  inventory: () => import("@/modules/data-rooms/server/roomInventory"),
  organize: () => import("@/modules/documents/server/organize"),
  documents: () => import("@/modules/documents/server/documentService"),
  startUpload: () => import("@/modules/documents/server/startUpload"),
  finishUpload: () => import("@/modules/documents/server/finishUpload"),
  scopeList: () => import("@/modules/documents/server/scopeList"),
  derivedContent: () => import("@/modules/documents/server/derivedContent"),
  pageText: () => import("@/modules/documents/server/pageText"),
  pagePicture: () => import("@/modules/documents/server/pagePicture"),
  documentVersions: () => import("./documentVersions"),
  redactionSuggestions: () =>
    import("@/modules/documents/server/redactionSuggestions"),
  billingStatus: () =>
    import("@/modules/billing/server/workspaceBillingStatus"),
  oneTimeCheckout: () => import("@/modules/billing/server/oneTimeCheckout"),
  pageImages: () => import("@/modules/documents/server/pageImages"),
  links: () => import("@/modules/public-links/server/linkService"),
  linkAccess: () => import("@/modules/public-links/server/linkAccessService"),
  analytics: () => import("@/modules/advanced-analytics/server/analyticsRead"),
  visits: () => import("@/modules/advanced-analytics/server/visits"),
  jobs: () => import("@/server/jobs/access"),
  jobBridge: () => import("./jobBridge"),
  extensionServer: () => import("./server"),
};

// --- Shared helpers --------------------------------------------------------

type HostOperation = (...args: never[]) => Promise<unknown>;

/**
 * Runs a host operation of the type given (so the callback is checked
 * against the extension contract); a throw is logged with the add-on and the
 * operation, and answers 500. Expected refusals are the services' own.
 */
const guarded = <Operation extends HostOperation>(
  addonId: string,
  operation: string,
  run: Operation,
): Operation =>
  (async (...args: unknown[]) => {
    try {
      return await (
        run as unknown as (...given: unknown[]) => Promise<unknown>
      )(...args);
    } catch (error) {
      processLogger.error(
        `[extension:${addonId}] host service ${operation} failed`,
        { error },
      );
      return serviceServerError();
    }
  }) as unknown as Operation;

/** The input as a record of unknown fields; anything else reads as empty. */
const fields = (input: unknown): Record<string, unknown> =>
  input !== null && typeof input === "object"
    ? (input as Record<string, unknown>)
    : {};

/**
 * Work for after the answer: Next's `after` inside a request, otherwise
 * (a job step, a hook) started at once without waiting for it.
 */
const runAfterResponse = (task: () => Promise<void>): void => {
  try {
    after(task);
    return;
  } catch {
    // Not inside a request.
  }
  void task().catch((error: unknown) => {
    processLogger.error("[extensions] deferred host work failed", { error });
  });
};

/** Runs an add-on hook after the answer. `runExtensionHook` never throws. */
const fireHook = <Point extends ExtensionHookPoint>(
  point: Point,
  payload: ExtensionHookPayloads[Point],
): void =>
  runAfterResponse(async () => {
    const { runExtensionHook } = await load.extensionServer();
    await runExtensionHook(point, payload);
  });

/** Jobs of add-on types are found through the job bridge; install it first. */
const loadJobs = async () => {
  const [{ installJobExtensionBridge }, jobs] = await Promise.all([
    load.jobBridge(),
    load.jobs(),
  ]);
  installJobExtensionBridge();
  return jobs;
};

/**
 * The caller, validated, when its user is still a member of its workspace
 * (the workspace's creator or a `workspace_members` row). 403 otherwise.
 */
const memberCaller = async (
  caller: ServiceCaller,
): Promise<ServiceResult<{ caller: ServiceCaller }>> => {
  const parsed = parseServiceCaller(caller);
  if (!parsed.ok) return parsed;
  const { userIsWorkspaceMember } = await load.jobs();
  const member = await userIsWorkspaceMember(
    parsed.caller.userId,
    parsed.caller.workspaceId,
  );
  if (!member) return serviceForbidden();
  return serviceOk({ caller: parsed.caller });
};

// --- Paid features ---------------------------------------------------------

/** The app's own four-part decision (item 5). Fails closed. */
export const createExtensionFeaturesHost = (
  addonId: string,
): ExtensionFeaturesHost => ({
  access: async (workspaceId, feature) => {
    try {
      const { getFeatureAccess } = await load.featureAccess();
      const access = await getFeatureAccess(workspaceId, feature);
      return {
        eligible: access.eligible === true,
        installed: access.installed === true,
        enabled: access.enabled === true,
        allowed: access.allowed === true,
        ...(access.unreadable === true ? { unreadable: true as const } : {}),
      };
    } catch (error) {
      processLogger.error(
        `[extension:${addonId}] host features.access failed`,
        { error },
      );
      return { ...NO_FEATURE_ACCESS, unreadable: true };
    }
  },
});

// --- Core services ---------------------------------------------------------

/** The right in the shape Core checks; null for one it does not know. */
const toCallerPermission = (right: ExtensionRight): CallerPermission | null => {
  switch (right.kind) {
    case "workspace.owner":
      return { kind: "workspace.owner" };
    case "library.read":
      return { kind: "workspace_documents.read" };
    case "library.edit":
      return { kind: "workspace_documents.edit" };
    case "data_room.create":
      return { kind: "data_room.create" };
    case "data_room.read":
    case "data_room.edit":
      return { kind: right.kind, roomId: String(right.dataRoomId) };
    default:
      return null;
  }
};

/** `readCallerPermission` in `src/server/serviceCaller.ts`. */
export const createExtensionRightsService = (
  addonId: string,
): ExtensionRightsService => ({
  check: guarded<ExtensionRightsService["check"]>(
    addonId,
    "rights.check",
    async (caller, input) => {
      const parsed = parseServiceCaller(caller);
      if (!parsed.ok) return parsed;
      const right = fields(fields(input).right) as ExtensionRight;
      if (right.kind === "workspace.member") {
        const { userIsWorkspaceMember } = await load.jobs();
        const allowed = await userIsWorkspaceMember(
          parsed.caller.userId,
          parsed.caller.workspaceId,
        );
        return serviceOk({ allowed });
      }
      const permission = toCallerPermission(right);
      if (!permission) return serviceInvalidInput("Unknown right.");
      const allowed = await readCallerPermission(parsed.caller, permission);
      return allowed === null
        ? serviceServerError("The right could not be read. Please try again.")
        : serviceOk({ allowed });
    },
  ),
});

/** `src/modules/data-rooms/server/roomService.ts`. */
export const createExtensionRoomsService = (
  addonId: string,
): ExtensionRoomsService => ({
  list: guarded<ExtensionRoomsService["list"]>(
    addonId,
    "rooms.list",
    async (caller, input) => (await load.rooms()).listRooms(caller, input),
  ),
  get: guarded<ExtensionRoomsService["get"]>(
    addonId,
    "rooms.get",
    async (caller, input) => (await load.rooms()).getRoom(caller, input),
  ),
  create: guarded<ExtensionRoomsService["create"]>(
    addonId,
    "rooms.create",
    async (caller, input) => {
      const result = await (await load.rooms()).createRoom(caller, input);
      if (!result.ok) return result;
      const { event, ...created } = result;
      // Only a first creation has an event; a replay returns the first room.
      if (event) fireHook(event.point, event.payload);
      return created;
    },
  ),
  update: guarded<ExtensionRoomsService["update"]>(
    addonId,
    "rooms.update",
    async (caller, input) => (await load.rooms()).updateRoom(caller, input),
  ),
  tree: guarded<ExtensionRoomsService["tree"]>(
    addonId,
    "rooms.tree",
    async (caller, input) => (await load.rooms()).getRoomTree(caller, input),
  ),
});

/** `src/modules/documents/server/organize.ts`. */
export const createExtensionFoldersService = (
  addonId: string,
): ExtensionFoldersService => ({
  create: guarded<ExtensionFoldersService["create"]>(
    addonId,
    "folders.create",
    async (caller, input) => {
      const given = fields(input);
      return (await load.organize()).createFolder(caller, {
        dataRoomId: given.dataRoomId as string | null,
        parentFolderId: given.parentFolderId as string | null,
        name: given.name as string,
      });
    },
  ),
  rename: guarded<ExtensionFoldersService["rename"]>(
    addonId,
    "folders.rename",
    async (caller, input) => {
      const given = fields(input);
      return (await load.organize()).renameFolder(caller, {
        folderId: given.folderId as string,
        name: given.name as string,
      });
    },
  ),
  move: guarded<ExtensionFoldersService["move"]>(
    addonId,
    "folders.move",
    async (caller, input) => {
      const given = fields(input);
      return (await load.organize()).moveFolder(caller, {
        folderId: given.folderId as string,
        parentFolderId: given.parentFolderId as string | null,
      });
    },
  ),
});

/**
 * Reads the document back after a write, for the full document shape
 * (with its `versionRef`). The write already checked the caller.
 */
const writtenDocument = async (caller: ServiceCaller, documentId: string) =>
  (await load.documents()).getDocument(caller, { documentId });

/**
 * `src/modules/documents/server/documentService.ts`, `scopeList.ts`,
 * `organize.ts`, `startUpload.ts` and `finishUpload.ts`.
 */
export const createExtensionDocumentsService = (
  addonId: string,
): ExtensionDocumentsService => ({
  listScope: guarded<ExtensionDocumentsService["listScope"]>(
    addonId,
    "documents.listScope",
    async (caller, input) =>
      (await load.scopeList()).listScopeDocuments(caller, input),
  ),
  organize: guarded<ExtensionDocumentsService["organize"]>(
    addonId,
    "documents.organize",
    async (caller, input) => {
      const result = await (
        await load.organize()
      ).organizeDocument(caller, input);
      if (!result.ok) return result;
      const read = await writtenDocument(caller, result.document.id);
      if (!read.ok) return read;
      return serviceOk({
        document: read.document,
        changed: result.changed,
        createdFolders: result.createdFolders,
      });
    },
  ),
  list: guarded<ExtensionDocumentsService["list"]>(
    addonId,
    "documents.list",
    async (caller, input) =>
      (await load.documents()).listDocuments(caller, input),
  ),
  get: guarded<ExtensionDocumentsService["get"]>(
    addonId,
    "documents.get",
    async (caller, input) =>
      (await load.documents()).getDocument(caller, input),
  ),
  rename: guarded<ExtensionDocumentsService["rename"]>(
    addonId,
    "documents.rename",
    async (caller, input) => {
      const given = fields(input);
      const result = await (
        await load.organize()
      ).renameDocument(caller, {
        documentId: given.documentId as string,
        title: given.title as string,
      });
      if (!result.ok) return result;
      const read = await writtenDocument(caller, result.document.id);
      if (!read.ok) return read;
      return serviceOk({ document: read.document, changed: result.changed });
    },
  ),
  move: guarded<ExtensionDocumentsService["move"]>(
    addonId,
    "documents.move",
    async (caller, input) => {
      const given = fields(input);
      const result = await (
        await load.organize()
      ).moveDocument(caller, {
        documentId: given.documentId as string,
        folderId: given.folderId as string | null,
      });
      if (!result.ok) return result;
      const read = await writtenDocument(caller, result.document.id);
      if (!read.ok) return read;
      return serviceOk({ document: read.document, changed: result.changed });
    },
  ),
  versions: guarded<ExtensionDocumentsService["versions"]>(
    addonId,
    "documents.versions",
    async (caller, input) =>
      (await load.documents()).listDocumentVersions(caller, input),
  ),
  content: guarded<ExtensionDocumentsService["content"]>(
    addonId,
    "documents.content",
    async (caller, input) =>
      (await load.documents()).getDocumentContent(caller, input),
  ),
  startUpload: guarded<ExtensionDocumentsService["startUpload"]>(
    addonId,
    "documents.startUpload",
    async (caller, input) => {
      const given = fields(input);
      const location = fields(given.location);
      let dataRoomId: string | null;
      if (location.kind === "workspace") dataRoomId = null;
      else if (location.kind === "data_room") {
        dataRoomId = location.dataRoomId as string;
      } else {
        return serviceInvalidInput("The upload's location is not valid.");
      }
      return (await load.startUpload()).startDocumentUpload(caller, {
        dataRoomId,
        folderId: given.folderId as string | null,
        fileName: given.fileName as string,
        contentType: given.contentType as string,
        sizeBytes: given.sizeBytes as number,
      });
    },
  ),
  finishUpload: guarded<ExtensionDocumentsService["finishUpload"]>(
    addonId,
    "documents.finishUpload",
    async (caller, input) => {
      const given = fields(input);
      const result = await (
        await load.finishUpload()
      ).finishDocumentUploadForCaller(
        caller,
        {
          storagePath: given.storagePath as string,
          intentToken: given.intentToken as string,
        },
        { runAfterResponse },
      );
      if (!result.ok) return result;
      const read = await writtenDocument(caller, result.document.id);
      if (!read.ok) return read;
      return serviceOk({
        document: read.document,
        // The conversion runs outside the job runner and has no job id.
        conversionJobId: null,
        conversionStarted: result.conversionStarted,
        replayed: result.repeated,
      });
    },
  ),
});

/** `src/modules/public-links/server/linkService.ts`. */
export const createExtensionLinksService = (
  addonId: string,
): ExtensionLinksService => ({
  list: guarded<ExtensionLinksService["list"]>(
    addonId,
    "links.list",
    async (caller, input) => (await load.links()).listLinks(caller, input),
  ),
  get: guarded<ExtensionLinksService["get"]>(
    addonId,
    "links.get",
    async (caller, input) => (await load.links()).getLink(caller, input),
  ),
  create: guarded<ExtensionLinksService["create"]>(
    addonId,
    "links.create",
    async (caller, input) => (await load.links()).createLink(caller, input),
  ),
  update: guarded<ExtensionLinksService["update"]>(
    addonId,
    "links.update",
    async (caller, input) => (await load.links()).updateLink(caller, input),
  ),
  disable: guarded<ExtensionLinksService["disable"]>(
    addonId,
    "links.disable",
    async (caller, input) => {
      const result = await (await load.links()).disableLink(caller, input);
      if (!result.ok) return result;
      const { event, ...disabled } = result;
      // Only the first disable has an event.
      if (event) fireHook(event.point, event.payload);
      return disabled;
    },
  ),
});

/** `src/modules/public-links/server/linkAccessService.ts`. */
export const createExtensionLinkAccessService = (
  addonId: string,
): ExtensionLinkAccessService => {
  const change =
    (mode: "grant" | "revoke") =>
    async (caller: ServiceCaller, input: unknown) => {
      const service = await load.linkAccess();
      const result =
        mode === "grant"
          ? await service.grantLinkAccess(caller, input)
          : await service.revokeLinkAccess(caller, input);
      if (!result.ok) return result;
      const { event, ...changed } = result;
      // Only a change has an event; it names the link whose rules changed.
      if (event) {
        fireHook(event.point, {
          ...event.payload,
          linkId: result.rules.linkId,
        });
      }
      return changed;
    };
  return {
    get: guarded<ExtensionLinkAccessService["get"]>(
      addonId,
      "linkAccess.get",
      async (caller, input) =>
        (await load.linkAccess()).getLinkAccess(caller, input),
    ),
    grant: guarded<ExtensionLinkAccessService["grant"]>(
      addonId,
      "linkAccess.grant",
      change("grant"),
    ),
    revoke: guarded<ExtensionLinkAccessService["revoke"]>(
      addonId,
      "linkAccess.revoke",
      change("revoke"),
    ),
  };
};

/** `analyticsRead.ts` and `visits.ts` in `src/modules/advanced-analytics/server/`. */
export const createExtensionAnalyticsService = (
  addonId: string,
): ExtensionAnalyticsService & ExtensionAnalyticsVisitsService => ({
  visits: guarded<ExtensionAnalyticsVisitsService["visits"]>(
    addonId,
    "analytics.visits",
    async (caller, input) =>
      (await load.visits()).readAnalyticsVisits(caller, input),
  ),
  room: guarded<ExtensionAnalyticsService["room"]>(
    addonId,
    "analytics.room",
    async (caller, input) =>
      (await load.analytics()).analyticsReadService.room(caller, input),
  ),
  document: guarded<ExtensionAnalyticsService["document"]>(
    addonId,
    "analytics.document",
    async (caller, input) =>
      (await load.analytics()).analyticsReadService.document(caller, input),
  ),
  visitors: guarded<ExtensionAnalyticsService["visitors"]>(
    addonId,
    "analytics.visitors",
    async (caller, input) =>
      (await load.analytics()).analyticsReadService.visitors(caller, input),
  ),
  pages: guarded<ExtensionAnalyticsService["pages"]>(
    addonId,
    "analytics.pages",
    async (caller, input) =>
      (await load.analytics()).analyticsReadService.pages(caller, input),
  ),
  downloads: guarded<ExtensionAnalyticsService["downloads"]>(
    addonId,
    "analytics.downloads",
    async (caller, input) =>
      (await load.analytics()).analyticsReadService.downloads(caller, input),
  ),
});

/**
 * `getPageTextCached` in `src/modules/documents/server/derivedContent.ts`:
 * `getPageText` behind the derived-content cache, which re-checks the
 * document, its current version and the caller's access on every read.
 * `findPhrases` in `pageText.ts` opens the file each time.
 */
export const createExtensionTextService = (
  addonId: string,
): ExtensionTextService => ({
  pageText: guarded<ExtensionTextService["pageText"]>(
    addonId,
    "text.pageText",
    async (caller, input) => {
      const { documentId, ...options } = fields(
        input,
      ) as unknown as ExtensionPageTextInput;
      return (await load.derivedContent()).getPageTextCached(
        caller,
        documentId,
        options,
      );
    },
  ),
  findPhrases: guarded<ExtensionTextService["findPhrases"]>(
    addonId,
    "text.findPhrases",
    async (caller, input) =>
      (await load.pageText()).findPhrases(caller, input.documentId, {
        versionRef: input.versionRef,
        phrases: input.phrases,
      }),
  ),
});

/** `src/modules/documents/server/pagePicture.ts`. */
export const createExtensionPagePictureService = (
  addonId: string,
): ExtensionPagePictureService => ({
  read: guarded<ExtensionPagePictureService["read"]>(
    addonId,
    "pagePicture.read",
    async (caller, input) => {
      const given = fields(input);
      if (typeof given.versionRef !== "string") {
        return serviceInvalidInput("Name the version to draw.");
      }
      return (await load.pagePicture()).getPagePicture(
        caller,
        given.documentId as string,
        given.pageIndex as number,
        { versionRef: given.versionRef },
      );
    },
  ),
});

/**
 * The manifest in the extension shape. The page box, the image points and
 * matrices serve region mapping, which is not part of the extension API.
 */
const toExtensionManifest = (
  manifest: PageImageManifest,
): ExtensionPageImagesManifest => {
  if (manifest.status !== "ok") return { status: manifest.status };
  return {
    status: "ok",
    versionRef: manifest.versionRef,
    rendition: manifest.rendition,
    pageCount: manifest.pageCount,
    recognitionPages: manifest.recognitionPages,
    pages: manifest.pages.map((page) => ({
      pageIndex: page.pageIndex,
      width: page.width,
      height: page.height,
      rotation: page.rotation,
      hasVisibleText: page.hasVisibleText,
      needsRecognition: page.needsRecognition,
      reason: page.reason,
      hasCommentText: page.hasCommentText,
      imageAvailable: page.imageAvailable,
      empty: page.empty,
      failure: page.failure,
      leftOutImages: page.leftOutImages,
      images: page.images.map((image) => ({
        imageIndex: image.imageIndex,
        status: image.status,
        reason: image.reason,
        pixelWidth: image.pixelWidth,
        pixelHeight: image.pixelHeight,
        placement: { ...image.placement },
        format: image.format,
        hasMask: image.hasMask,
      })),
    })),
  };
};

/** `src/modules/documents/server/pageImages.ts`. */
export const createExtensionPageImagesService = (
  addonId: string,
): ExtensionPageImagesService => ({
  manifest: guarded<ExtensionPageImagesService["manifest"]>(
    addonId,
    "pageImages.manifest",
    async (caller, input) => {
      const result = await (
        await load.pageImages()
      ).getPageImageManifest(caller, fields(input).documentId as string);
      if (!result.ok) return result;
      return serviceOk({ manifest: toExtensionManifest(result.manifest) });
    },
  ),
  image: guarded<ExtensionPageImagesService["image"]>(
    addonId,
    "pageImages.image",
    async (caller, input) => {
      const given = fields(input);
      return (await load.pageImages()).getPageImage(
        caller,
        given.documentId as string,
        given.pageIndex as number,
        given.imageIndex as number,
        { versionRef: given.versionRef as string },
      );
    },
  ),
});

/** `src/modules/data-rooms/server/roomInventory.ts` (a Core job). */
export const createExtensionInventoryService = (
  addonId: string,
): ExtensionInventoryService => ({
  start: guarded<ExtensionInventoryService["start"]>(
    addonId,
    "inventory.start",
    async (caller, input) => {
      await loadJobs();
      const given = fields(input);
      return (await load.inventory()).startRoomInventory(caller, {
        dataRoomId: given.dataRoomId as string,
        requestKey: given.requestKey as string | undefined,
      });
    },
  ),
  read: guarded<ExtensionInventoryService["read"]>(
    addonId,
    "inventory.read",
    async (caller, input) => {
      await loadJobs();
      const given = fields(input);
      return (await load.inventory()).readRoomInventory(caller, {
        jobId: given.jobId as string,
        limit: given.limit as number | undefined,
        cursor: given.cursor as string | null | undefined,
      });
    },
  ),
});

/**
 * `submitRedactionSuggestions` in
 * `src/modules/documents/server/redactionSuggestions.ts`. Suggestions only
 * wait for a person's review; nothing is removed until a person applies them.
 */
export const createExtensionRedactionService = (
  addonId: string,
): ExtensionRedactionService => ({
  submitSuggestions: guarded<ExtensionRedactionService["submitSuggestions"]>(
    addonId,
    "redaction.submitSuggestions",
    async (caller, input) =>
      (await load.redactionSuggestions()).submitRedactionSuggestions(caller, {
        documentId: input.documentId,
        versionRef: input.versionRef,
        source: input.source,
        suggestions: input.suggestions,
        uncheckedPages: input.uncheckedPages,
        requestKey: input.requestKey,
      }),
  ),
});

export const createExtensionCoreServices = (
  addonId: string,
): ExtensionCoreServices => ({
  rights: createExtensionRightsService(addonId),
  rooms: createExtensionRoomsService(addonId),
  folders: createExtensionFoldersService(addonId),
  documents: createExtensionDocumentsService(addonId),
  links: createExtensionLinksService(addonId),
  linkAccess: createExtensionLinkAccessService(addonId),
  analytics: createExtensionAnalyticsService(addonId),
  text: createExtensionTextService(addonId),
  pagePicture: createExtensionPagePictureService(addonId),
  pageImages: createExtensionPageImagesService(addonId),
  inventory: createExtensionInventoryService(addonId),
  redaction: createExtensionRedactionService(addonId),
});

// --- Document versions -----------------------------------------------------

/** `documentVersions.ts`. No caller: it answers for documents already known. */
export const createExtensionDocumentVersionsHost = (
  addonId: string,
): ExtensionDocumentVersionsHost => ({
  current: guarded<ExtensionDocumentVersionsHost["current"]>(
    addonId,
    "documentVersions.current",
    async (input) =>
      (await load.documentVersions()).readCurrentDocumentVersions(input),
  ),
});

// --- Jobs ------------------------------------------------------------------

/**
 * `src/server/jobs/access.ts`. Enqueue takes the add-on's own job types only;
 * get and cancel check the workspace, the job's access rule and the
 * add-on's `canAccess` on every call.
 */
export const createExtensionJobsHost = (
  addonId: string,
): ExtensionJobsHost => ({
  enqueue: guarded<ExtensionJobsHost["enqueue"]>(
    addonId,
    "jobs.enqueue",
    async (caller, input) =>
      // The job module validates the payload as plain JSON itself.
      (await loadJobs()).enqueueExtensionJobForCaller(
        caller,
        input as unknown as ExtensionEnqueueJobInput,
      ),
  ),
  get: guarded<ExtensionJobsHost["get"]>(
    addonId,
    "jobs.get",
    async (caller, input) =>
      (await loadJobs()).getJobForCaller(caller, fields(input).jobId as string),
  ),
  cancel: guarded<ExtensionJobsHost["cancel"]>(
    addonId,
    "jobs.cancel",
    async (caller, input) =>
      (await loadJobs()).cancelJobForCaller(
        caller,
        fields(input).jobId as string,
      ),
  ),
});

// --- Rate limits -----------------------------------------------------------

const RATE_LIMIT_BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RATE_LIMIT_IDENTIFIER_PATTERN = /^[^\s@]{1,200}$/;

const rateLimitInputSchema = z.object({
  bucket: z.string().regex(RATE_LIMIT_BUCKET_PATTERN),
  identifier: z.string().regex(RATE_LIMIT_IDENTIFIER_PATTERN),
  limit: z.number().int().min(1).max(1_000_000),
  windowSeconds: z.number().int().min(1).max(86_400),
  increment: z.number().int().min(0).max(1_000).optional(),
});

/**
 * Core's fixed-window counter (`record_rate_limit_attempt`, as
 * `consumeRateLimit` in `src/server/rateLimit.ts` calls it). The add-on's
 * buckets are stored as `ext:<addonId>:<bucket>`, apart from Core's. The
 * window is computed once, so the answer's `resetAt` is the end of the
 * window that was counted. Fails closed.
 */
export const createExtensionRateLimitHost = (
  addonId: string,
): ExtensionRateLimitHost => ({
  consume: async (
    input: ExtensionRateLimitInput,
  ): Promise<ExtensionRateLimitDecision> => {
    const now = Date.now();
    const given = fields(input);
    const fallbackWindow =
      typeof given.windowSeconds === "number" &&
      Number.isInteger(given.windowSeconds) &&
      given.windowSeconds >= 1 &&
      given.windowSeconds <= 86_400
        ? given.windowSeconds
        : 60;
    const refuse = (windowSeconds: number): ExtensionRateLimitDecision => {
      const resetAtMs =
        computeWindowStart(now, windowSeconds).getTime() +
        windowSeconds * 1_000;
      return {
        allowed: false,
        count: null,
        limit:
          typeof given.limit === "number" && Number.isFinite(given.limit)
            ? given.limit
            : 0,
        remaining: 0,
        resetAt: new Date(resetAtMs).toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1_000)),
      };
    };

    const parsed = rateLimitInputSchema.safeParse(input);
    if (!parsed.success) {
      processLogger.warn(
        `[extension:${addonId}] host rateLimit.consume refused an invalid input`,
      );
      return refuse(fallbackWindow);
    }
    const { bucket, identifier, limit, windowSeconds } = parsed.data;
    const increment = parsed.data.increment ?? 1;
    const windowStart = computeWindowStart(now, windowSeconds);
    const resetAtMs = windowStart.getTime() + windowSeconds * 1_000;

    try {
      const { data: count, error } = await createSupabaseServiceClient().rpc(
        "record_rate_limit_attempt",
        {
          p_bucket: `ext:${addonId}:${bucket}`,
          p_identifier: identifier,
          p_window_start: windowStart.toISOString(),
          p_increment: increment,
        },
      );
      if (error || typeof count !== "number") {
        processLogger.error(
          `[extension:${addonId}] host rateLimit.consume failed`,
          { bucket, error },
        );
        return refuse(windowSeconds);
      }
      return {
        allowed: count <= limit,
        count,
        limit,
        remaining: Math.max(0, limit - count),
        resetAt: new Date(resetAtMs).toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1_000)),
      };
    } catch (error) {
      processLogger.error(
        `[extension:${addonId}] host rateLimit.consume failed`,
        { bucket, error },
      );
      return refuse(windowSeconds);
    }
  },
});

// --- Audit -----------------------------------------------------------------

const AUDIT_NAME_PATTERN = /^[a-z][a-z0-9_]{0,99}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUDIT_METADATA_MAX_BYTES = 16 * 1024;

/**
 * Core's own audit names. An add-on row may not use them, so it can never
 * pass for a Core action on the audit screen or in an export. The resource
 * types are the audited tables and the resource kinds the screen reads; the
 * event types are the trigger operations and Core's named events.
 */
const CORE_AUDIT_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  "audit_events",
  "comment",
  "comment_thread",
  "comment_threads",
  "comments",
  "data_room",
  "data_room_documents",
  "data_room_members",
  "data_rooms",
  "document",
  "document_deletion_claims",
  "documents",
  "folder",
  "folders",
  "link",
  "links",
  "room_access",
  "workspace",
  "workspace_members",
  "workspace_user_group_emails",
  "workspace_user_groups",
  "workspaces",
]);
const CORE_AUDIT_RESOURCE_PREFIXES = ["link_"] as const;
const CORE_AUDIT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "insert",
  "update",
  "delete",
  "document_viewed",
  "document_downloaded",
  "data_room_opened",
  "data_room_zip_downloaded",
]);
const CORE_AUDIT_EVENT_PREFIXES = ["comment_", "link_access_"] as const;

const isCoreAuditName = (
  name: string,
  names: ReadonlySet<string>,
  prefixes: readonly string[],
): boolean =>
  names.has(name) || prefixes.some((prefix) => name.startsWith(prefix));

const optionalUuid = z
  .string()
  .regex(UUID_PATTERN)
  .transform((value) => value.toLowerCase())
  .nullish()
  .transform((value) => value ?? null);

/** Shortened, never refused, so an odd name cannot lose the entry. */
const auditResourceName = z
  .string()
  .nullish()
  .transform((value) => value?.trim().slice(0, 200) || null);

const auditRecordInputSchema = z.object({
  resourceName: auditResourceName,
  eventType: z
    .string()
    .regex(AUDIT_NAME_PATTERN)
    .refine(
      (name) =>
        !isCoreAuditName(
          name,
          CORE_AUDIT_EVENT_TYPES,
          CORE_AUDIT_EVENT_PREFIXES,
        ),
      { message: "This event type is Core's" },
    ),
  resourceType: z
    .string()
    .regex(AUDIT_NAME_PATTERN)
    .refine(
      (name) =>
        !isCoreAuditName(
          name,
          CORE_AUDIT_RESOURCE_TYPES,
          CORE_AUDIT_RESOURCE_PREFIXES,
        ),
      { message: "This resource type is Core's" },
    ),
  resourceId: optionalUuid,
  documentId: optionalUuid,
  dataRoomId: optionalUuid,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/** Plain JSON within the size limit, or null. */
const toAuditMetadata = (
  value: Record<string, unknown> | undefined,
): { [key: string]: Json } | null => {
  try {
    const text = JSON.stringify(value ?? {});
    if (new TextEncoder().encode(text).byteLength > AUDIT_METADATA_MAX_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(text);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as { [key: string]: Json };
  } catch {
    return null;
  }
};

const INVALID_AUDIT_ENTRY =
  "The audit entry is not valid, or names one of Core's own actions.";
const INVALID_AUDIT_METADATA =
  "The audit metadata must be a JSON object of at most 16 KiB.";

/** The metadata of an add-on's row; Core's own keys win. */
const addonAuditMetadata = (
  addonId: string,
  metadata: { [key: string]: Json },
  resourceName: string | null,
): { [key: string]: Json } => {
  const { resource_name: _reserved, ...given } = metadata;
  return {
    ...given,
    ...(resourceName ? { resource_name: resourceName } : {}),
    addon: addonId,
  };
};

// The same reference shapes as a caller's actor (`serviceCallerSchema`).
const actorName = z
  .string()
  .trim()
  .max(200)
  .optional()
  .transform((name) => name || undefined);
const workspaceAuditActorSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("member"),
    userId: z.string().regex(UUID_PATTERN),
  }),
  z.object({
    type: z.literal("key"),
    ref: z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,195}$/),
    name: actorName,
  }),
  z.object({
    type: z.literal("agent"),
    ref: z.string().regex(/^grant:[A-Za-z0-9][A-Za-z0-9._-]{0,193}$/),
    name: actorName,
  }),
  z.object({
    type: z.literal("system"),
    ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    name: z.string().trim().min(1).max(200),
  }),
]);

const workspaceAuditInputSchema = auditRecordInputSchema
  .omit({ documentId: true, dataRoomId: true })
  .extend({
    workspaceId: z.string().regex(UUID_PATTERN),
    actor: workspaceAuditActorSchema,
  });

/** One row about the workspace itself, for an actor who may have left it. */
const recordWorkspaceAuditEntry = async (
  addonId: string,
  input: unknown,
): Promise<ServiceResult> => {
  const given = fields(input);
  // A file or a room would be recorded without the check `record` makes.
  if (given.documentId || given.dataRoomId) {
    return serviceInvalidInput(
      "An entry for the workspace names no file and no room.",
    );
  }
  const parsed = workspaceAuditInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput(INVALID_AUDIT_ENTRY);
  const { actor, ...entry } = parsed.data;
  const metadata = toAuditMetadata(entry.metadata);
  if (!metadata) return serviceInvalidInput(INVALID_AUDIT_METADATA);

  const workspace = await createSupabaseServiceClient()
    .from("workspaces")
    .select("id")
    .eq("id", entry.workspaceId)
    .maybeSingle();
  if (workspace.error) {
    processLogger.error(
      `[extension:${addonId}] host audit.recordForWorkspace failed`,
      { eventType: entry.eventType, error: workspace.error },
    );
    return serviceServerError("The audit entry was not recorded.");
  }
  if (!workspace.data) return serviceNotFound();

  const written = await recordServerAuditEvent({
    workspaceId: entry.workspaceId,
    actor:
      actor.type === "member"
        ? { type: "member", userId: actor.userId }
        : {
            type: actor.type,
            ref:
              actor.type === "system"
                ? `addon:${addonId}:${actor.ref}`
                : actor.ref,
          },
    actorDisplay:
      actor.type === "member" ? undefined : { name: actor.name ?? null },
    eventType: entry.eventType,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    metadata: addonAuditMetadata(addonId, metadata, entry.resourceName),
  });
  if (!written.ok) {
    processLogger.error(
      `[extension:${addonId}] host audit.recordForWorkspace failed`,
      { eventType: entry.eventType, error: written.error },
    );
    return serviceServerError("The audit entry was not recorded.");
  }
  return serviceOk();
};

/**
 * The audit writer (`recordServerAuditEvent`), under the caller's
 * actor, for the add-on's own actions. The caller's user must be a member
 * of the workspace, and a room or document the row names must be one the
 * user may read. Core adds `addon: <id>` to the metadata.
 */
export const createExtensionAuditHost = (
  addonId: string,
): ExtensionAuditHost => ({
  recordForWorkspace: guarded<ExtensionAuditHost["recordForWorkspace"]>(
    addonId,
    "audit.recordForWorkspace",
    (input) => recordWorkspaceAuditEntry(addonId, input),
  ),
  record: guarded<ExtensionAuditHost["record"]>(
    addonId,
    "audit.record",
    async (caller, input) => {
      const member = await memberCaller(caller);
      if (!member.ok) return member;
      const who = member.caller;

      const parsed = auditRecordInputSchema.safeParse(input);
      if (!parsed.success) {
        return serviceInvalidInput(INVALID_AUDIT_ENTRY);
      }
      const entry = parsed.data;
      const metadata = toAuditMetadata(entry.metadata);
      if (!metadata) {
        return serviceInvalidInput(INVALID_AUDIT_METADATA);
      }

      if (entry.dataRoomId) {
        const canRead = await callerHasPermission(who, {
          kind: "data_room.read",
          roomId: entry.dataRoomId,
        });
        if (!canRead) return serviceNotFound();
      }
      if (entry.documentId) {
        const document = await (
          await load.documents()
        ).getDocument(who, { documentId: entry.documentId });
        if (!document.ok) return document;
      }

      const written = await recordServerAuditEvent({
        workspaceId: who.workspaceId,
        actor: callerAuditActor(who),
        actorDisplay: callerAuditActorDisplay(who),
        eventType: entry.eventType,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        documentId: entry.documentId,
        dataRoomId: entry.dataRoomId,
        metadata: addonAuditMetadata(addonId, metadata, entry.resourceName),
      });
      if (!written.ok) {
        processLogger.error(`[extension:${addonId}] host audit.record failed`, {
          eventType: entry.eventType,
          error: written.error,
        });
        return serviceServerError("The audit entry was not recorded.");
      }
      return serviceOk();
    },
  ),
});

// --- Billing ---------------------------------------------------------------

/** The workspace's plan and subscription, or 503 when it cannot be read. */
const readBilling = async (
  workspaceId: string,
  askStripe: boolean,
): Promise<ServiceResult<{ billing: ExtensionWorkspaceBilling }>> => {
  const billing = await (
    await load.billingStatus()
  ).readWorkspaceBillingStatus(workspaceId, undefined, { askStripe });
  if (!billing) {
    return serviceFailure(
      503,
      EXTENSION_SERVICE_UNAVAILABLE_CODE,
      "The workspace's billing could not be read. Try again shortly.",
    );
  }
  return serviceOk({ billing });
};

/**
 * `billing.workspaceBilling`: the workspace's plan and subscription, read
 * from the billing module, for a member of the workspace.
 * `billing.readForWorkspace`: the same without a caller. With
 * `currentPeriod` it asks Stripe when the stored period is over or the first
 * payment after a trial is due.
 * `createOneTimeCheckout`: `createOneTimeCheckoutForAddon` in
 * `src/modules/billing/server/oneTimeCheckout.ts`.
 */
export const createExtensionBillingHost = (
  addonId: string,
): ExtensionBillingHost => ({
  workspaceBilling: guarded<ExtensionBillingHost["workspaceBilling"]>(
    addonId,
    "billing.workspaceBilling",
    async (caller: ServiceCaller) => {
      const member = await memberCaller(caller);
      if (!member.ok) return member;
      return readBilling(member.caller.workspaceId, false);
    },
  ),
  readForWorkspace: guarded<ExtensionBillingHost["readForWorkspace"]>(
    addonId,
    "billing.readForWorkspace",
    async (workspaceId, options) =>
      typeof workspaceId === "string" && UUID_PATTERN.test(workspaceId)
        ? readBilling(
            workspaceId.toLowerCase(),
            options?.currentPeriod === true,
          )
        : serviceInvalidInput("The workspace is not valid."),
  ),
  createOneTimeCheckout: guarded<ExtensionBillingHost["createOneTimeCheckout"]>(
    addonId,
    "billing.createOneTimeCheckout",
    async (caller, input) =>
      (await load.oneTimeCheckout()).createOneTimeCheckoutForAddon(addonId)(
        caller,
        input,
      ),
  ),
});

export type ExtensionHostServices = {
  readonly features: ExtensionFeaturesHost;
  readonly services: ExtensionCoreServices;
  readonly jobs: ExtensionJobsHost;
  readonly rateLimit: ExtensionRateLimitHost;
  readonly documentVersions: ExtensionDocumentVersionsHost;
  readonly audit: ExtensionAuditHost;
  readonly billing: ExtensionBillingHost;
};

/** Every host member since version 2, for `createExtensionBackgroundHost`. */
export const createExtensionHostServices = (
  addonId: string,
): ExtensionHostServices => ({
  features: createExtensionFeaturesHost(addonId),
  services: createExtensionCoreServices(addonId),
  jobs: createExtensionJobsHost(addonId),
  rateLimit: createExtensionRateLimitHost(addonId),
  documentVersions: createExtensionDocumentVersionsHost(addonId),
  audit: createExtensionAuditHost(addonId),
  billing: createExtensionBillingHost(addonId),
});
