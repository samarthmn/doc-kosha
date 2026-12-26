/**
 * The public contract between DocKosha and an optional add-on.
 *
 * DocKosha builds and runs without an add-on. When one is linked, it gives
 * the app two entry points, `server` and `client`, and each exports one
 * `manifest`. The app checks `manifest.apiVersion` against
 * `EXTENSION_API_VERSION` and ignores the add-on when they differ.
 *
 * Version 2 adds Core services an add-on calls for a named caller
 * (`ServiceCaller`), background jobs, rate limits, audit rows and billing on
 * the host; routes under `/api/v1/`; three slots; seven hooks; and billing
 * event handlers. Every version-1 member is unchanged.
 *
 * This package holds types only, apart from `EXTENSION_API_VERSION`.
 */
import type { ComponentType } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Raise this on any change an existing add-on could break on. */
export const EXTENSION_API_VERSION = 2;

export type ExtensionApiVersion = typeof EXTENSION_API_VERSION;

// ---------------------------------------------------------------------------
// Shared pieces

/** The four viewer languages. Every add-on string exists in all four. */
export type ExtensionViewerLanguage = "en" | "fr" | "es" | "de";

/** Viewer text by language. A missing language is a type error. */
export type ExtensionViewerMessages<Key extends string = string> = {
  readonly [Language in ExtensionViewerLanguage]: Readonly<Record<Key, string>>;
};

/** Who caused a change. Mirrors the app's job and audit actor. */
export type ExtensionActor = {
  type: "member" | "viewer" | "key" | "agent" | "system" | "unknown";
  userId?: string;
  /** Key, agent or system component name. Never a credential. */
  ref?: string;
  linkId?: string;
  viewerKey?: string;
};

export type ExtensionLogger = {
  info: (message: string, context?: Record<string, unknown>) => void;
  warn: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
};

/** The actor fields of an audit entry, as `list_audit_events` returns them. */
export type ExtensionAuditActorFields = {
  type: string | null | undefined;
  name?: string | null;
  email?: string | null;
  ref?: string | null;
};

/**
 * The app's display text for audit entries. These are the functions the
 * audit screen itself calls, so text an add-on builds with them (an export,
 * for example) equals what the screen shows.
 */
export type ExtensionAuditText = {
  /** Text for an action key such as `document.uploaded`. */
  actionLabel: (action: string) => string;
  /** Text for a resource kind such as `document`; null for an unknown kind. */
  resourceKindLabel: (kind: string | null | undefined) => string | null;
  /** The resource's name, or "Deleted <kind>" when the name is empty. */
  resourceLabel: (
    kind: string | null | undefined,
    name: string | null | undefined,
  ) => string;
  /** The actor's name, or an honest fallback for its type. */
  actorLabel: (actor: ExtensionAuditActorFields) => string;
  /** The actor type's short text, for example "Viewer". */
  actorTypeLabel: (type: string | null | undefined) => string;
};

/** Text helpers the app shares, so add-on output matches the app's own. */
export type ExtensionTextHelpers = {
  audit: ExtensionAuditText;
  /**
   * One CSV line, ending in a line feed, written the way the app writes CSV:
   * every cell quoted, quotes doubled, and a cell that starts like a formula
   * neutralised with a leading `'`.
   */
  csvRow: (cells: readonly unknown[]) => string;
};

// ---------------------------------------------------------------------------
// Core services (version 2)
//
// Every service takes a `ServiceCaller` and answers a `ServiceResult`. Core
// checks the caller's own rights again on every call, so an add-on can only
// narrow what a member may do, never widen it. A service never throws for an
// expected refusal; an unexpected error answers `{ ok: false, status: 500 }`.

/**
 * The audit actor of a service call. `ref` is a short reference such as
 * `key:<keyId>` or `grant:<grantId>`, never a credential. A key's `name` is
 * its display name (1 to 200 characters), saved with every audit entry the
 * call writes; without it the entry shows only the reference.
 */
export type ServiceCallerActor =
  | { type: "member"; userId: string }
  | { type: "key"; ref: string; name?: string }
  | { type: "agent"; ref: string };

/** Extra rights the add-on grants the call. Each one defaults to false. */
export type ServiceCallerCapabilities = {
  /**
   * May make a link easier to open: remove a password, NDA, email check or
   * access-list entry, extend the expiry, allow downloads or remove a
   * watermark. Without it Core refuses such a change with 403.
   */
  canWeakenGates?: boolean;
};

/**
 * Who a service call is for. `userId` is the member whose current rights
 * apply; `actor` is what the audit log records.
 */
export type ServiceCaller = {
  workspaceId: string;
  userId: string;
  actor: ServiceCallerActor;
  capabilities?: ServiceCallerCapabilities;
};

/** Codes every service may answer. A service may add its own. */
export type ServiceErrorCode =
  | "INVALID_INPUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "GONE"
  | "PAYLOAD_TOO_LARGE"
  | "QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  | "FEATURE_NOT_ALLOWED"
  | "SERVICE_UNAVAILABLE"
  | "SERVER_ERROR"
  | (string & {});

/** An expected refusal. `message` is safe to show; it never holds secrets. */
export type ServiceFailure = {
  ok: false;
  /** The HTTP status a route should answer with. */
  status: number;
  code: ServiceErrorCode;
  message: string;
};

/** `{ ok: true, ...payload }` or a refusal. */
export type ServiceResult<Payload extends object = object> =
  ({ ok: true } & Payload) | ServiceFailure;

/** One service operation: a caller, a typed input, a result. */
export type ServiceOperation<Input, Payload extends object> = (
  caller: ServiceCaller,
  input: Input,
) => Promise<ServiceResult<Payload>>;

/** Keyset paging. `limit` defaults to 50 and is at most 200. */
export type ServicePageRequest = {
  limit?: number;
  /** The `nextCursor` of the previous page; omit for the first page. */
  cursor?: string | null;
};

/** One page of a list, ordered by `(createdAt, id)`. */
export type ServicePage<Item> = {
  items: readonly Item[];
  /** Null on the last page. */
  nextCursor: string | null;
};

/** JSON values a job may store. */
export type ExtensionJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly ExtensionJsonValue[]
  | { readonly [key: string]: ExtensionJsonValue | undefined };

export type ExtensionJsonObject = {
  readonly [key: string]: ExtensionJsonValue | undefined;
};

// --- Paid features ---------------------------------------------------------

/**
 * A workspace's access to a paid feature. `eligible`: the plan includes it
 * (and, for features that need a paid subscription, the subscription is
 * active and inside its period, never a trial). `installed`: the add-on's
 * manifest lists it. `enabled`: the server switch is on. `allowed`: all three.
 */
export type ExtensionFeatureAccess = {
  eligible: boolean;
  installed: boolean;
  enabled: boolean;
  allowed: boolean;
};

export type ExtensionFeaturesHost = {
  /** Fails closed: an unknown feature or any error answers all false. */
  access: (
    workspaceId: string,
    feature: string,
  ) => Promise<ExtensionFeatureAccess>;
};

// --- Data rooms and folders ------------------------------------------------

export type ExtensionDataRoom = {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  isDisabled: boolean;
  createdBy: string;
  createdAt: string;
};

export type ExtensionFolder = {
  id: string;
  workspaceId: string;
  /** Null for a folder among the workspace's own documents. */
  dataRoomId: string | null;
  /** Null for a top-level folder. */
  parentFolderId: string | null;
  name: string;
  createdBy: string;
  createdAt: string;
};

/** One folder of a new room's tree. Keys exist only inside the request. */
export type ExtensionRoomTreeFolderInput = {
  key: string;
  /** Null or omitted for a top-level folder. */
  parentKey?: string | null;
  name: string;
};

export type ExtensionRoomCreateInput = {
  /** The same key from the same actor returns the first room. */
  requestKey: string;
  name: string;
  description?: string | null;
  folders?: readonly ExtensionRoomTreeFolderInput[];
};

export type ExtensionCreatedRoomFolder = {
  key: string;
  parentKey: string | null;
  folder: ExtensionFolder;
};

export type ExtensionRoomUpdateInput = {
  dataRoomId: string;
  name?: string;
  description?: string | null;
};

/** One entry of a room's tree, folders and documents together. */
export type ExtensionRoomTreeEntry =
  | {
      kind: "folder";
      id: string;
      parentFolderId: string | null;
      name: string;
      createdAt: string;
    }
  | {
      kind: "document";
      id: string;
      folderId: string | null;
      title: string;
      fileType: string;
      sizeBytes: number;
      createdAt: string;
    };

export type ExtensionRoomsService = {
  list: ServiceOperation<
    ServicePageRequest,
    { page: ServicePage<ExtensionDataRoom> }
  >;
  get: ServiceOperation<{ dataRoomId: string }, { room: ExtensionDataRoom }>;
  create: ServiceOperation<
    ExtensionRoomCreateInput,
    {
      /** True when `requestKey` returned an earlier room. */
      replayed: boolean;
      room: ExtensionDataRoom;
      folders: readonly ExtensionCreatedRoomFolder[];
    }
  >;
  update: ServiceOperation<
    ExtensionRoomUpdateInput,
    { room: ExtensionDataRoom }
  >;
  tree: ServiceOperation<
    { dataRoomId: string } & ServicePageRequest,
    { page: ServicePage<ExtensionRoomTreeEntry> }
  >;
};

/**
 * A folder write's answer. `changed` is false when the request asked for
 * what was already there (the same name, the same parent): nothing was
 * written and no audit row was added.
 */
export type ExtensionFolderWriteResult = {
  folder: ExtensionFolder;
  changed: boolean;
};

export type ExtensionFoldersService = {
  /**
   * Inside a room when `dataRoomId` is set, otherwise among workspace
   * documents. A name already used by a sibling folder (ignoring case) is
   * refused.
   */
  create: ServiceOperation<
    {
      dataRoomId: string | null;
      parentFolderId: string | null;
      name: string;
    },
    ExtensionFolderWriteResult
  >;
  rename: ServiceOperation<
    { folderId: string; name: string },
    ExtensionFolderWriteResult
  >;
  /**
   * Within the same room, or within workspace documents. Never into itself
   * or one of its own folders.
   */
  move: ServiceOperation<
    { folderId: string; parentFolderId: string | null },
    ExtensionFolderWriteResult
  >;
};

// --- Documents -------------------------------------------------------------

/**
 * Identifies the current file of a document: `dv_` and 32 hex characters. It
 * changes on every replacement and redaction. Derived data is valid only
 * while it matches the document's current `versionRef`.
 */
export type ExtensionVersionRef = string;

/** `original` for a PDF; `converted` (the PDF rendition) for an Office file. */
export type ExtensionRendition = "original" | "converted";

export type ExtensionConversionStatus =
  "pending" | "in_progress" | "completed" | "failed" | (string & {});

export type ExtensionDocument = {
  id: string;
  workspaceId: string;
  dataRoomId: string | null;
  folderId: string | null;
  title: string;
  fileType: string;
  sizeBytes: number;
  numPages: number | null;
  conversionStatus: ExtensionConversionStatus;
  versionRef: ExtensionVersionRef;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** Metadata of one version. Old versions never give access to content. */
export type ExtensionDocumentVersion = {
  /** Null for the current version. */
  id: string | null;
  current: boolean;
  /** Set for the current version only. */
  versionRef: ExtensionVersionRef | null;
  title: string;
  fileType: string;
  sizeBytes: number;
  /** When this version became the document's current file. */
  createdAt: string;
  /** When this version was replaced; null for the current version. */
  replacedAt: string | null;
  /**
   * `current`; `available` for a previous version whose file is kept;
   * `pruned` for one whose file was removed by the workspace's version limit.
   */
  state: ExtensionDocumentVersionState;
};

export type ExtensionDocumentVersionState = "current" | "available" | "pruned";

/** Where documents live: the workspace's own documents, or one room. */
export type ExtensionDocumentLocation =
  { kind: "workspace" } | { kind: "data_room"; dataRoomId: string };

export type ExtensionDocumentListInput = ServicePageRequest & {
  location: ExtensionDocumentLocation;
  /** A folder's documents; null for top-level only; omitted for every folder. */
  folderId?: string | null;
};

/** A short-lived link to the current version's permitted file. */
export type ExtensionDocumentContent = {
  url: string;
  expiresAt: string;
  versionRef: ExtensionVersionRef;
  rendition: ExtensionRendition;
  fileName: string;
  contentType: string;
  sizeBytes: number;
};

export type ExtensionUploadStartInput = {
  location: ExtensionDocumentLocation;
  folderId: string | null;
  fileName: string;
  contentType: string;
  sizeBytes: number;
};

/** Where to put the bytes, and the proof to finish the upload with. */
export type ExtensionUploadTicket = {
  uploadUrl: string;
  method: "PUT";
  /** Headers the upload must send unchanged. */
  headers: Readonly<Record<string, string>>;
  storagePath: string;
  /** Opaque; pass it to `finishUpload` unchanged. */
  intentToken: string;
  expiresAt: string;
};

export type ExtensionUploadFinishInput = {
  storagePath: string;
  intentToken: string;
};

export type ExtensionDocumentsService = {
  list: ServiceOperation<
    ExtensionDocumentListInput,
    { page: ServicePage<ExtensionDocument> }
  >;
  get: ServiceOperation<
    { documentId: string },
    { document: ExtensionDocument }
  >;
  /**
   * The file type's extension is kept. A title already used in the same
   * folder (ignoring case) is refused. `changed` is false when the title was
   * already this one.
   */
  rename: ServiceOperation<
    { documentId: string; title: string },
    { document: ExtensionDocument; changed: boolean }
  >;
  /**
   * Within the same room, or within workspace documents. `changed` is false
   * when the document was already in that folder.
   */
  move: ServiceOperation<
    { documentId: string; folderId: string | null },
    { document: ExtensionDocument; changed: boolean }
  >;
  /**
   * The current version first, then previous versions newest first (by
   * `replacedAt`, as the app's version history lists them).
   */
  versions: ServiceOperation<
    { documentId: string } & ServicePageRequest,
    { page: ServicePage<ExtensionDocumentVersion> }
  >;
  /**
   * The current version only; counted in the workspace's bandwidth. An
   * Office file gives its converted PDF, and 409 until it is converted.
   */
  content: ServiceOperation<
    { documentId: string },
    { content: ExtensionDocumentContent }
  >;
  /** Checks type, size and quota before it hands out an upload URL. */
  startUpload: ServiceOperation<
    ExtensionUploadStartInput,
    { upload: ExtensionUploadTicket }
  >;
  /**
   * Safe to repeat: the same upload finishes into one document. Runs the
   * `document.uploadFinished` hook after a first finish.
   */
  finishUpload: ServiceOperation<
    ExtensionUploadFinishInput,
    {
      document: ExtensionDocument;
      /**
       * The conversion job, when the file needs one. Always null for now:
       * an Office file's conversion starts after the answer, outside the
       * job runner, and has no job id. Watch `conversionStatus` instead.
       */
      conversionJobId: string | null;
      /** True when this finish started the document's conversion. */
      conversionStarted: boolean;
      /** True when an earlier finish of the same upload made the document. */
      replayed: boolean;
    }
  >;
};

// --- Sharing links ---------------------------------------------------------

/**
 * What a link opens. Links to one folder of a room are not offered: create
 * refuses a `folderId`, and links read back with it null.
 */
export type ExtensionLinkTarget =
  | { kind: "document"; documentId: string }
  | { kind: "data_room"; dataRoomId: string; folderId?: string | null };

export type ExtensionLinkDynamicWatermark = {
  email: boolean;
  ip: boolean;
  datetime: boolean;
  variables: boolean;
};

export type ExtensionViewerLanguageOverride = ExtensionViewerLanguage | null;

/** A link's settings. Never holds a password hash or an NDA's text. */
export type ExtensionLink = {
  id: string;
  workspaceId: string;
  name: string;
  target: ExtensionLinkTarget;
  shortCode: string;
  customSlug: string | null;
  access: "public" | "protected";
  hasPassword: boolean;
  emailVerification: boolean;
  ndaGate: boolean;
  ndaTemplateId: string | null;
  expiresAt: string | null;
  openOnce: boolean;
  canDownload: boolean;
  applyWatermark: boolean;
  watermarkId: string | null;
  dynamicWatermark: ExtensionLinkDynamicWatermark;
  screenshotProtection: boolean;
  collectEmailForAnalytics: boolean;
  emailNotify: boolean;
  language: ExtensionViewerLanguageOverride;
  /** True once the link is disabled; a disabled link never opens again. */
  disabled: boolean;
  disabledAt: string | null;
  /** When an open-once link was opened; it then serves only that browser. */
  openOnceUsedAt: string | null;
  /** Questions and answers shown to viewers. */
  showQas: boolean;
  curatedQas: ReadonlyArray<{ question: string; answer: string }>;
  showFeedback: boolean;
  commentsEnabled: boolean;
  commentsVisibility: ExtensionLinkCommentsVisibility;
  createdBy: string;
  createdAt: string;
};

/** `shared`: viewers see each other's comments; `private`: only their own. */
export type ExtensionLinkCommentsVisibility = "shared" | "private";

/** Settings a link may be created or updated with. */
export type ExtensionLinkSettingsInput = {
  name?: string;
  /** A new password; null removes it. Hashed by Core, never stored as text. */
  password?: string | null;
  emailVerification?: boolean;
  ndaGate?: boolean;
  ndaTemplateId?: string | null;
  expiresAt?: string | null;
  openOnce?: boolean;
  canDownload?: boolean;
  applyWatermark?: boolean;
  watermarkId?: string | null;
  dynamicWatermark?: Partial<ExtensionLinkDynamicWatermark>;
  screenshotProtection?: boolean;
  collectEmailForAnalytics?: boolean;
  emailNotify?: boolean;
  customSlug?: string | null;
  language?: ExtensionViewerLanguageOverride;
  showQas?: boolean;
  curatedQas?: ReadonlyArray<{ question: string; answer: string }>;
  showFeedback?: boolean;
  commentsEnabled?: boolean;
  commentsVisibility?: ExtensionLinkCommentsVisibility;
};

/** What made an allowed link update easier to open. */
export type ExtensionLinkWeakeningReason =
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
  | "screenshot_protection_removed"
  | (string & {});

export type ExtensionLinkCreateInput = ExtensionLinkSettingsInput & {
  target: ExtensionLinkTarget;
  name: string;
};

export type ExtensionLinkListInput = ServicePageRequest & {
  /** Only links to this document or room. */
  target?: ExtensionLinkTarget;
};

export type ExtensionLinksService = {
  list: ServiceOperation<
    ExtensionLinkListInput,
    { page: ServicePage<ExtensionLink> }
  >;
  get: ServiceOperation<{ linkId: string }, { link: ExtensionLink }>;
  create: ServiceOperation<ExtensionLinkCreateInput, { link: ExtensionLink }>;
  /**
   * Changes only the fields given. A change that makes the link easier to
   * open needs `caller.capabilities.canWeakenGates` (else 403
   * `WEAKENING_NOT_ALLOWED`, nothing written). A disabled link cannot be
   * changed (409 `LINK_DISABLED`). `weakening` lists how an allowed change
   * made the link easier to open; `changed` is false when nothing changed.
   */
  update: ServiceOperation<
    { linkId: string } & ExtensionLinkSettingsInput,
    {
      link: ExtensionLink;
      changed: boolean;
      weakening: readonly ExtensionLinkWeakeningReason[];
    }
  >;
  /**
   * Closes the link for good. Repeating it changes nothing (`changed:
   * false`). The first disable runs the `link.disabled` hook.
   */
  disable: ServiceOperation<
    { linkId: string },
    { link: ExtensionLink; changed: boolean }
  >;
};

// --- Link access lists -----------------------------------------------------

/** Who a rule names: one email address or one of the workspace's groups. */
export type ExtensionLinkAccessSubject =
  { kind: "email"; email: string } | { kind: "group"; groupId: string };

export type ExtensionLinkAccessSubjects = {
  emails: readonly string[];
  groupIds: readonly string[];
};

/**
 * The viewer rules on a link. Every link has link-wide allow and block lists
 * (emails and groups). A room link also has allow rules for the whole room,
 * for folders and for documents. Group members are never listed.
 */
export type ExtensionLinkAccessRules =
  | {
      kind: "document";
      linkId: string;
      allowed: ExtensionLinkAccessSubjects;
      blocked: ExtensionLinkAccessSubjects;
    }
  | {
      kind: "data_room";
      linkId: string;
      /** The link-wide lists; the viewer applies them to room links too. */
      allowed: ExtensionLinkAccessSubjects;
      blocked: ExtensionLinkAccessSubjects;
      room: ExtensionLinkAccessSubjects;
      folders: ReadonlyArray<
        { folderId: string } & ExtensionLinkAccessSubjects
      >;
      documents: ReadonlyArray<
        { documentId: string } & ExtensionLinkAccessSubjects
      >;
    };

/**
 * One rule to grant or revoke.
 * - `scope: link`: the link-wide allow or block list, on any link.
 * - `scope: room | folder | document`: a room link's allow rules.
 * - `list: "block"` exists for the link scope only.
 *
 * Every folder, document and group must belong to the link's workspace and
 * room; a group from anywhere else answers like one that does not exist.
 * At most 100 entries per call.
 */
export type ExtensionLinkAccessEntry = {
  list: "allow" | "block";
  scope:
    | { kind: "link" }
    | { kind: "room" }
    | { kind: "folder"; folderId: string }
    | { kind: "document"; documentId: string };
  subject: ExtensionLinkAccessSubject;
};

/** What made an allowed revoke easier to open. */
export type ExtensionLinkAccessWeakeningReason =
  | "block_entry_removed"
  | "allow_list_removed"
  | "room_rules_removed"
  | (string & {});

/**
 * A grant's or revoke's answer. `changed` is false when every entry was
 * already in (or already out of) its list; a change runs the
 * `access.changed` hook. `weakened` is empty for grants.
 */
export type ExtensionLinkAccessChange = {
  rules: ExtensionLinkAccessRules;
  changed: boolean;
  weakened: readonly ExtensionLinkAccessWeakeningReason[];
};

export type ExtensionLinkAccessService = {
  get: ServiceOperation<
    { linkId: string },
    { rules: ExtensionLinkAccessRules }
  >;
  /**
   * Adds entries, all or none. Granting never weakens a gate. An email may
   * not end up both allowed and blocked.
   */
  grant: ServiceOperation<
    { linkId: string; entries: readonly ExtensionLinkAccessEntry[] },
    ExtensionLinkAccessChange
  >;
  /**
   * Removes entries, all or none. Removing a block entry, the last
   * allow-list entry or the last room, folder or document rule needs
   * `caller.capabilities.canWeakenGates` (else 403 `WEAKENING_NOT_ALLOWED`).
   */
  revoke: ServiceOperation<
    { linkId: string; entries: readonly ExtensionLinkAccessEntry[] },
    ExtensionLinkAccessChange
  >;
};

// --- Analytics -------------------------------------------------------------

/**
 * A period of analytics, ISO timestamps (`from` inclusive, `to` exclusive).
 * Omitted ends mean the whole retained period (365 days). Analytics are kept
 * per UTC day, so a period covers whole UTC days: the day of `from` through
 * the day of the last instant before `to`. The answer's `period` gives the
 * days actually counted.
 */
export type ExtensionAnalyticsPeriod = {
  from?: string | null;
  to?: string | null;
};

/**
 * Every analytics answer. When `dataAvailable` is false (outside retention,
 * or nothing recorded) the numbers are null, never zero.
 */
export type ExtensionAnalyticsAnswer<Data> = {
  dataAvailable: boolean;
  period: { from: string | null; to: string | null };
  data: Data | null;
};

export type ExtensionRoomAnalytics = {
  dataRoomId: string;
  views: number;
  uniqueViews: number;
  downloads: number;
  timeMs: number;
};

export type ExtensionDocumentAnalytics = {
  documentId: string;
  views: number;
  uniqueViewers: number;
  pageViews: number;
  revisits: number;
  downloads: number;
  timeMs: number;
  lastSeenAt: string | null;
  links: ReadonlyArray<{
    linkId: string;
    views: number;
    uniqueViewers: number;
    downloads: number;
    timeMs: number;
    lastSeenAt: string | null;
  }>;
};

/**
 * One visitor on one link, as the app's analytics screen shows them. Only
 * visitors whose email the link collects for analytics are listed; anonymous
 * and withheld identities never are. `viewerKey` is an opaque id, stable
 * within the workspace. No IP address exists. Lists are ordered by
 * `lastSeenAt` (newest first), then `viewerKey`, then `linkId`.
 */
export type ExtensionAnalyticsVisitor = {
  viewerKey: string;
  email: string | null;
  linkId: string;
  views: number;
  downloads: number;
  timeMs: number;
  lastSeenAt: string;
};

export type ExtensionAnalyticsPage = {
  /** One-based, as the analytics screen shows pages. */
  pageNumber: number;
  timeMs: number;
};

export type ExtensionDocumentAnalyticsInput = ExtensionAnalyticsPeriod & {
  documentId: string;
  /** Only this link's numbers. */
  linkId?: string | null;
  /**
   * `current` (the default, as the app's screen opens) counts the current
   * file only; `all` counts every version, replaced ones included.
   */
  versions?: "current" | "all" | null;
};

export type ExtensionAnalyticsService = {
  room: ServiceOperation<
    ExtensionAnalyticsPeriod & { dataRoomId: string },
    { analytics: ExtensionAnalyticsAnswer<ExtensionRoomAnalytics> }
  >;
  document: ServiceOperation<
    ExtensionDocumentAnalyticsInput,
    { analytics: ExtensionAnalyticsAnswer<ExtensionDocumentAnalytics> }
  >;
  visitors: ServiceOperation<
    ExtensionDocumentAnalyticsInput & ServicePageRequest,
    {
      analytics: ExtensionAnalyticsAnswer<{
        page: ServicePage<ExtensionAnalyticsVisitor>;
      }>;
    }
  >;
  pages: ServiceOperation<
    ExtensionDocumentAnalyticsInput,
    {
      analytics: ExtensionAnalyticsAnswer<{
        pages: readonly ExtensionAnalyticsPage[];
      }>;
    }
  >;
  downloads: ServiceOperation<
    ExtensionDocumentAnalyticsInput,
    {
      analytics: ExtensionAnalyticsAnswer<{
        total: number;
        byLink: ReadonlyArray<{ linkId: string; downloads: number }>;
      }>;
    }
  >;
};

// --- Page text and page images ---------------------------------------------

/**
 * A rectangle on a page, in percent (0 to 100) of the page as displayed,
 * after rotation. The same unit the redaction tools use.
 */
export type ExtensionPageRegion = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type ExtensionPageRotation = 0 | 90 | 180 | 270;

/** One answer per document; only `ok` and `image_only_pages` carry pages. */
export type ExtensionDocumentReadStatus =
  | "ok"
  | "image_only_pages"
  | "unsupported_format"
  | "not_converted"
  | "engine_unsupported"
  | "not_accessible";

export type ExtensionPageText = {
  /** Zero-based. */
  pageIndex: number;
  /** Visible text only: invisible text and text outside the page are left out. */
  text: string;
  hasVisibleText: boolean;
  imageOnly: boolean;
  /**
   * No visible text, but the page draws something (a scan, text drawn as
   * outlines) or could not be read. Never true for a blank page.
   */
  needsRecognition: boolean;
  /** Why the page has no usable text; set exactly when `needsRecognition` is. */
  reason: ExtensionPageReadReason | null;
  /** A comment or form field a reader can see has text; it is not in `text`. */
  hasCommentText: boolean;
  /** Draws nothing visible. */
  empty: boolean;
  /** Page size in PDF points, before rotation; 0 when it could not be read. */
  width: number;
  height: number;
  rotation: ExtensionPageRotation;
  /** Characters left out because they were invisible or outside the page. */
  omittedCharacters: number;
  /** Why the page could not be read; null when it was read. */
  failure: ExtensionPageReadFailure | null;
};

/** Why one page could not be read. */
export type ExtensionPageReadFailure =
  "unsupported" | "too_large" | "unreadable";

/**
 * Why a page has no text that can be used. On the first four the page could
 * not be read and `failure` is set too.
 */
export type ExtensionPageReadReason =
  /** The page's data is broken or cut off. */
  | "damaged"
  /** Over a limit on size, memory or time. */
  | "too_complex"
  /** Uses something the engine does not know. */
  | "unsupported"
  /** It is not certain what a reader sees on the page. */
  | "visibility_unclear"
  /** A scan or a picture. */
  | "scan"
  /** The font does not say which letters it shows. */
  | "unknown_letters"
  /** Shapes, small pictures or comments only. */
  | "no_text";

export type ExtensionPageTextAnswer =
  | {
      status: "ok" | "image_only_pages";
      versionRef: ExtensionVersionRef;
      rendition: ExtensionRendition;
      pageCount: number;
      pages: readonly ExtensionPageText[];
    }
  | {
      status: Exclude<ExtensionDocumentReadStatus, "ok" | "image_only_pages">;
    };

export type ExtensionTextService = {
  /** Text of the current version's permitted rendition. */
  pageText: ServiceOperation<
    {
      documentId: string;
      /** Zero-based, inclusive. Omitted: every page. */
      pages?: { from: number; to: number };
    },
    { text: ExtensionPageTextAnswer }
  >;
};

export type ExtensionPageImageStatus = "ok" | "too_large" | "unreadable";

/** One image embedded in a page. */
export type ExtensionPageImageInfo = {
  /** Zero-based within the page. */
  imageIndex: number;
  status: ExtensionPageImageStatus;
  /**
   * Machine reason for `too_large` or `unreadable` (`jbig2`, `pixel_limit`,
   * `partly_hidden`, `visibility_unclear`).
   */
  reason: string | null;
  /** Null when the image could not be read. */
  pixelWidth: number | null;
  pixelHeight: number | null;
  /** Where the image sits on the page (may reach outside 0 to 100). */
  placement: ExtensionPageRegion;
  /** JPEG is passed through; other formats are served as PNG. */
  format: "jpeg" | "png" | null;
  /** The image has a mask or soft mask, which is not applied to its bytes. */
  hasMask: boolean;
};

export type ExtensionPageImagesPage = {
  pageIndex: number;
  width: number;
  height: number;
  rotation: ExtensionPageRotation;
  hasVisibleText: boolean;
  /** No visible text: recognition would be needed to read this page. */
  needsRecognition: boolean;
  /** Why the page has no usable text; set exactly when `needsRecognition` is. */
  reason: ExtensionPageReadReason | null;
  /** A comment or form field a reader can see has text. */
  hasCommentText: boolean;
  /** False when no usable image exists, for example text drawn as outlines. */
  imageAvailable: boolean;
  /** Draws nothing visible. */
  empty: boolean;
  /** Why the page could not be read; null when it was read. */
  failure: ExtensionPageReadFailure | null;
  /** Also listed on a `visibility_unclear` page; each has its own status. */
  images: readonly ExtensionPageImageInfo[];
  /** Images drawn hidden, transparent, clipped away or off the page. */
  leftOutImages: number;
};

export type ExtensionPageImagesManifest =
  | {
      status: "ok";
      versionRef: ExtensionVersionRef;
      rendition: ExtensionRendition;
      pageCount: number;
      /** Zero-based pages that need recognition, in order. */
      recognitionPages: readonly number[];
      pages: readonly ExtensionPageImagesPage[];
    }
  | { status: Exclude<ExtensionDocumentReadStatus, "ok" | "image_only_pages"> };

export type ExtensionPageImageAnswer =
  | {
      status: "ok";
      contentType: "image/jpeg" | "image/png";
      bytes: Uint8Array;
      pixelWidth: number;
      pixelHeight: number;
      versionRef: ExtensionVersionRef;
      pageIndex: number;
      imageIndex: number;
      placement: ExtensionPageRegion;
    }
  | {
      status:
        | "too_large"
        | "unreadable"
        | "not_accessible"
        | "stale_version"
        | "engine_unsupported"
        | "unsupported_format"
        | "not_converted";
    };

export type ExtensionPageImagesService = {
  manifest: ServiceOperation<
    { documentId: string },
    { manifest: ExtensionPageImagesManifest }
  >;
  /** One image at a time; access and `versionRef` are checked on each call. */
  image: ServiceOperation<
    {
      documentId: string;
      versionRef: ExtensionVersionRef;
      pageIndex: number;
      imageIndex: number;
    },
    { image: ExtensionPageImageAnswer }
  >;
};

// --- Room inventory --------------------------------------------------------

export type ExtensionInventoryEntryStatus =
  "eligible" | "skipped" | "unreadable" | "unknown_pages";

export type ExtensionInventoryEntry = {
  documentId: string;
  folderId: string | null;
  title: string;
  fileType: string;
  status: ExtensionInventoryEntryStatus;
  /** Null when not known. */
  pageCount: number | null;
  versionRef: ExtensionVersionRef;
};

export type ExtensionInventoryTotals = {
  files: number;
  eligibleFiles: number;
  eligiblePages: number;
  skippedFiles: number;
  unreadableFiles: number;
  unknownPageFiles: number;
};

export type ExtensionInventoryService = {
  /** Starts (or returns) the room's inventory job for this caller. */
  start: ServiceOperation<
    { dataRoomId: string; requestKey?: string },
    { job: ExtensionJobView }
  >;
  /** `complete` is true, and `totals` set, only after the last folder. */
  read: ServiceOperation<
    { jobId: string } & ServicePageRequest,
    {
      job: ExtensionJobView;
      complete: boolean;
      totals: ExtensionInventoryTotals | null;
      page: ServicePage<ExtensionInventoryEntry>;
    }
  >;
};

// --- Redaction suggestions -------------------------------------------------

export type ExtensionRedactionSuggestionInput = {
  pageIndex: number;
  region: ExtensionPageRegion;
  /** A short reason shown to the reviewer, for example "Email address". */
  label: string;
};

export type ExtensionRedactionSuggestion = ExtensionRedactionSuggestionInput & {
  id: string;
  state: "pending" | "approved" | "rejected";
};

export type ExtensionRedactionService = {
  /**
   * Stores suggestions for a person to review in the redaction studio.
   * Nothing is removed until they approve it there. Refused when
   * `versionRef` is not the document's current one.
   */
  submitSuggestions: ServiceOperation<
    {
      documentId: string;
      versionRef: ExtensionVersionRef;
      suggestions: readonly ExtensionRedactionSuggestionInput[];
      requestKey?: string;
    },
    {
      setId: string;
      versionRef: ExtensionVersionRef;
      suggestions: readonly ExtensionRedactionSuggestion[];
    }
  >;
};

/** Core's services, each checking the caller's rights on every call. */
export type ExtensionCoreServices = {
  readonly rooms: ExtensionRoomsService;
  readonly folders: ExtensionFoldersService;
  readonly documents: ExtensionDocumentsService;
  readonly links: ExtensionLinksService;
  readonly linkAccess: ExtensionLinkAccessService;
  readonly analytics: ExtensionAnalyticsService;
  readonly text: ExtensionTextService;
  readonly pageImages: ExtensionPageImagesService;
  readonly inventory: ExtensionInventoryService;
  readonly redaction: ExtensionRedactionService;
};

// --- Jobs ------------------------------------------------------------------

export type ExtensionJobStatus =
  "queued" | "running" | "succeeded" | "failed" | "cancelled" | "dead";

/** A job's state. No payload and no lease token. */
export type ExtensionJobView = {
  id: string;
  type: string;
  workspaceId: string | null;
  status: ExtensionJobStatus;
  progress: ExtensionJsonValue | null;
  attempts: number;
  maxAttempts: number;
  steps: number;
  lastErrorCode: string | null;
  cancelRequestedAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export type ExtensionJobEnqueueInput = {
  /** One of the add-on's own `jobHandlers` types. Core types are refused. */
  type: string;
  payload: ExtensionJsonObject;
  /** With `type`, identifies the job: the same key returns the same job. */
  idempotencyKey: string;
  maxAttempts?: number;
  /** ISO timestamp; the job waits until then. */
  runAfter?: string;
};

export type ExtensionJobsHost = {
  /** The job runs for `caller.workspaceId` with `caller.actor`. */
  enqueue: ServiceOperation<
    ExtensionJobEnqueueInput,
    { job: ExtensionJobView; created: boolean }
  >;
  /** Checks the workspace, the job's access rule and the add-on's `canAccess`. */
  get: ServiceOperation<{ jobId: string }, { job: ExtensionJobView }>;
  /** A waiting job stops at once, a running one at its next step. */
  cancel: ServiceOperation<{ jobId: string }, { job: ExtensionJobView }>;
};

// --- Rate limits -----------------------------------------------------------

export type ExtensionRateLimitInput = {
  /**
   * The add-on's bucket name: lower-case letters, digits, ".", "_" and "-",
   * at most 64 characters. Core keeps it apart from Core's own buckets.
   */
  bucket: string;
  /**
   * A workspace, key or other id, at most 200 characters, without spaces or
   * "@". Never an IP address or an email.
   */
  identifier: string;
  /** Whole number, 1 to 1,000,000. */
  limit: number;
  /** Whole seconds, 1 to 86,400. Windows are fixed, aligned to the epoch. */
  windowSeconds: number;
  /** Whole number, 0 to 1,000. Defaults to 1; 0 only reads the count. */
  increment?: number;
};

/**
 * Fails closed: an invalid input or any error answers `allowed: false` with
 * a null count.
 */
export type ExtensionRateLimitDecision = {
  allowed: boolean;
  count: number | null;
  limit: number;
  remaining: number;
  /** When the current window ends (ISO). */
  resetAt: string;
  /** Seconds until the window ends; for `Retry-After`. */
  retryAfterSeconds: number;
};

export type ExtensionRateLimitHost = {
  consume: (
    input: ExtensionRateLimitInput,
  ) => Promise<ExtensionRateLimitDecision>;
};

// --- Audit -----------------------------------------------------------------

/**
 * One add-on audit row. The add-on names its own actions: Core refuses event
 * and resource types that are Core's (`insert`, `update`, `delete`,
 * `comment_*`, `link_access_*`, the viewer events; the resources
 * `documents`, `data_rooms`, `folders`, `links`, `link_*`, comments, room
 * members, user groups, workspaces). The audit screen lists only Core's own
 * actions, so an add-on row never shows there as a Core action. Core adds
 * `addon: <add-on id>` to the metadata.
 */
export type ExtensionAuditRecordInput = {
  /** Lowercase snake_case, for example `api_key_created`. */
  eventType: string;
  /** Lowercase snake_case, for example `api_keys`. */
  resourceType: string;
  resourceId?: string | null;
  documentId?: string | null;
  dataRoomId?: string | null;
  /** Never secrets, passwords or document content. At most 16 KiB of JSON. */
  metadata?: ExtensionJsonObject;
};

export type ExtensionAuditHost = {
  /**
   * Records one audit row in `caller.workspaceId`, under `caller.actor`.
   * The caller's user must be a member of the workspace; a `dataRoomId` or
   * `documentId` must be one the user may read.
   */
  record: ServiceOperation<ExtensionAuditRecordInput, object>;
};

// --- Billing ---------------------------------------------------------------

export type ExtensionPlanId = "free" | "essential" | "plus" | "max";

export type ExtensionSubscriptionStatus =
  | "none"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "expired"
  | "incomplete";

/**
 * A workspace's subscription, read-only. `planId` is the subscription's plan
 * even when the subscription no longer gives access to it (`free` without a
 * subscription); decide with `paidActive` or `trialActive`.
 */
export type ExtensionWorkspaceBilling = {
  workspaceId: string;
  planId: ExtensionPlanId;
  billingInterval: "month" | "year";
  status: ExtensionSubscriptionStatus;
  /** Active, paid and inside its period. A trial is never paid. */
  paidActive: boolean;
  /** A trial that has not ended yet. */
  trialActive: boolean;
  trialEndsAt: string | null;
  currentPeriodEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
};

export type ExtensionOneTimeCheckoutInput = {
  /** The add-on's own id for this purchase; returned in billing events. */
  reference: string;
  productName: string;
  description?: string;
  /** Lower-case ISO currency code, for example `usd`. */
  currency: string;
  /** Price of one unit in the currency's smallest unit. */
  unitAmount: number;
  quantity: number;
  /** App paths, starting with "/". */
  successPath: string;
  cancelPath: string;
  /** Short text values only. Core adds the workspace and the add-on id. */
  metadata?: Readonly<Record<string, string>>;
};

export type ExtensionBillingHost = {
  /**
   * The plan and subscription of `caller.workspaceId`. The caller's user
   * must be a member of the workspace.
   */
  workspaceBilling: (
    caller: ServiceCaller,
  ) => Promise<ServiceResult<{ billing: ExtensionWorkspaceBilling }>>;
  /**
   * A one-time payment checkout for the workspace. Core refuses a caller
   * who is not the workspace owner.
   */
  createOneTimeCheckout: ServiceOperation<
    ExtensionOneTimeCheckoutInput,
    { checkoutSessionId: string; url: string; expiresAt: string }
  >;
};

/** What the app lends an add-on outside a request (hooks and jobs). */
export type ExtensionBackgroundHost = {
  readonly apiVersion: ExtensionApiVersion;
  readonly log: ExtensionLogger;
  /** The app's text helpers (audit labels, CSV). */
  readonly text: ExtensionTextHelpers;
  /** Service-role client. Bypasses row-level security: check access first. */
  createServiceDatabaseClient: () => SupabaseClient;
  /** Whether the workspace's plan includes the feature. Fails closed. */
  hasWorkspaceFeature: (
    workspaceId: string,
    feature: string,
  ) => Promise<boolean>;
  /** Renders one of the add-on's `emails` by id and sends it. */
  sendEmail: (message: {
    to: string;
    emailId: string;
    data?: unknown;
  }) => Promise<void>;
  /** The add-on's viewer text in one language, as the app accepted it. */
  getViewerMessages: (
    language: ExtensionViewerLanguage,
  ) => Readonly<Record<string, string>>;
  /** Version 2: paid-feature access in four parts. Fails closed. */
  readonly features: ExtensionFeaturesHost;
  /** Version 2: Core services for a named caller. */
  readonly services: ExtensionCoreServices;
  /** Version 2: the add-on's own background jobs. */
  readonly jobs: ExtensionJobsHost;
  /** Version 2: fixed-window limits on Core's limiter. Fails closed. */
  readonly rateLimit: ExtensionRateLimitHost;
  /** Version 2: audit rows under the caller's actor. */
  readonly audit: ExtensionAuditHost;
  /** Version 2: the workspace's plan and one-time checkouts. */
  readonly billing: ExtensionBillingHost;
};

export type ExtensionSignedInUser = {
  id: string;
  email: string | null;
};

/** What the app lends an add-on inside a request (routes). */
export type ExtensionRequestHost = ExtensionBackgroundHost & {
  /** The signed-in member, or null for anyone else. */
  getSignedInUser: () => Promise<ExtensionSignedInUser | null>;
  /** Client with the caller's own session: row-level security applies. */
  createUserDatabaseClient: () => Promise<SupabaseClient>;
  /** Whether the signed-in member owns the workspace. False when signed out. */
  isSignedInWorkspaceOwner: (workspaceId: string) => Promise<boolean>;
};

// ---------------------------------------------------------------------------
// 1. Routes, served under /api/x/<path>, and (version 2) under /api/v1/<path>

export type ExtensionHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Where a route is served. `x` (the default): /api/x/<path>, for the
 * add-on's own app screens. `v1`: /api/v1/<path>, the public REST API
 * version 1. A route is served under its own prefix only.
 */
export type ExtensionRoutePrefix = "x" | "v1";

export type ExtensionRouteContext = {
  /** Values of the `:name` segments in the route's path. */
  params: Readonly<Record<string, string>>;
  /** The request's segments after /api/x/ (or /api/v1/). */
  path: readonly string[];
  /** The prefix the request came in under. */
  prefix: ExtensionRoutePrefix;
  host: ExtensionRequestHost;
};

export type ExtensionRouteHandler = (
  request: Request,
  context: ExtensionRouteContext,
) => Response | Promise<Response>;

export type ExtensionRoute = {
  method: ExtensionHttpMethod;
  /**
   * Segments after /api/x/, separated by "/". A segment is either literal
   * (letters, digits, ".", "_", "-") or a `:name` parameter. Example:
   * `"sample/items/:itemId"`. The first route that matches wins.
   */
  path: string;
  handler: ExtensionRouteHandler;
  /** Version 2. Omitted means `x`. */
  prefix?: ExtensionRoutePrefix;
};

// ---------------------------------------------------------------------------
// 2. Screens, shown to signed-in members under /x/<path>

/** Server side of a screen: the server decides whether the path exists. */
export type ExtensionScreenDeclaration = {
  id: string;
  /** Same syntax as `ExtensionRoute.path`, after /x/. */
  path: string;
  /** Page title. */
  title: string;
};

export type ExtensionScreenProps = {
  path: readonly string[];
  params: Readonly<Record<string, string>>;
  /** The member's current workspace, when the app knows it. */
  workspaceId: string | null;
};

/** Client side of a screen: the component for a declared screen id. */
export type ClientExtensionScreen = {
  id: string;
  component: ComponentType<ExtensionScreenProps>;
};

// ---------------------------------------------------------------------------
// 3. Slots: controls inside existing screens

/**
 * The audit screen's scope. A document inside a data room is shown with the
 * room as well (`dataRoomId`): entries must match both, as on the screen.
 * Maps to `p_document_id` / `p_data_room_id` of `list_audit_events`.
 */
export type AuditLogScope =
  | { kind: "document"; documentId: string; dataRoomId?: string | null }
  | { kind: "data_room"; dataRoomId: string };

/**
 * One actor of the actor filter, exactly as `list_audit_actors` returns it.
 * Maps to `p_actor_type`, `p_actor_user_id`, `p_actor_ref` and
 * `p_actor_email` (`email` counts for viewers only).
 */
export type AuditLogActorFilter = {
  type: "member" | "viewer" | "key" | "agent" | "system" | "unknown";
  userId: string | null;
  ref: string | null;
  email: string | null;
};

/** The audit screen's filters, as the screen currently applies them. */
export type AuditLogFilters = {
  /** ISO timestamp, inclusive (`p_from`). */
  from: string | null;
  /** ISO timestamp, exclusive (`p_to`). */
  to: string | null;
  /** Action keys, for example `document.uploaded` (`p_actions`); empty means every action. */
  actions: readonly string[];
  /** The actor filter, or null for every actor. */
  actor: AuditLogActorFilter | null;
};

export type AuditLogActionsSlotContext = {
  workspaceId: string;
  scope: AuditLogScope;
  filters: AuditLogFilters;
};

/**
 * Version 2. The settings screen's tabs. `isOwner` only shapes what the tab
 * shows; every route the tab calls checks ownership again.
 */
export type SettingsTabsSlotContext = {
  workspaceId: string;
  isOwner: boolean;
};

/** Version 2. Controls on a data room's screen. */
export type DataRoomActionsSlotContext = {
  workspaceId: string;
  dataRoomId: string;
  /** Whether the member may edit the room, as the screen knows it. */
  canEdit: boolean;
};

/** Version 2. Controls on a document's screen or row. */
export type DocumentActionsSlotContext = {
  workspaceId: string;
  documentId: string;
  dataRoomId: string | null;
  /** Whether the member may edit the document, as the screen knows it. */
  canEdit: boolean;
};

/** Every slot id and the context its host screen passes in. */
export type ExtensionSlotContexts = {
  "audit-log.actions": AuditLogActionsSlotContext;
  "settings.tabs": SettingsTabsSlotContext;
  "data-room.actions": DataRoomActionsSlotContext;
  "document.actions": DocumentActionsSlotContext;
};

export type ExtensionSlotId = keyof ExtensionSlotContexts;

export type ExtensionSlotProps<Id extends ExtensionSlotId> = {
  context: ExtensionSlotContexts[Id];
};

export type ExtensionSlotEntry<Id extends ExtensionSlotId> = {
  /** Paid feature the control belongs to; the host screen may gate on it. */
  feature?: string;
  component: ComponentType<ExtensionSlotProps<Id>>;
  /**
   * Version 2. Tells entries of one slot apart (letters, digits, ".", "_",
   * "-"). Needed in a list, and for `settings.tabs`, where it is the tab's
   * key in the address.
   */
  id?: string;
  /** Version 2. A tab's or button's text. Needed for `settings.tabs`. */
  label?: string;
  /**
   * Version 2, `settings.tabs` only. A paid feature's key: the app leaves the
   * tab out while that feature's server switch is off. It does not look at
   * the workspace's plan.
   */
  hiddenUntilEnabled?: string;
};

/**
 * One entry, or (version 2) a list of entries shown in order. The app drops
 * a malformed version-2 entry, logs why, and shows the rest.
 */
export type ExtensionSlots = {
  readonly [Id in ExtensionSlotId]?:
    ExtensionSlotEntry<Id> | readonly ExtensionSlotEntry<Id>[];
};

// ---------------------------------------------------------------------------
// 4. Server hooks. An error is logged and never breaks the app.

export type ExtensionHookPayloads = {
  "dataRoom.created": {
    workspaceId: string;
    dataRoomId: string;
    actor: ExtensionActor;
  };
  "document.uploadFinished": {
    workspaceId: string;
    documentId: string;
    dataRoomId: string | null;
    actor: ExtensionActor;
  };
  "job.dead": {
    jobId: string;
    type: string;
    workspaceId: string | null;
    /** A safe reason code, never a raw error. */
    lastErrorCode: string | null;
    attempts: number;
  };
  /** Version 2. A new file replaced the document's current one. */
  "document.replaced": {
    workspaceId: string;
    documentId: string;
    dataRoomId: string | null;
    previousVersionRef: ExtensionVersionRef | null;
    versionRef: ExtensionVersionRef;
    actor: ExtensionActor;
  };
  /** Version 2. The document was deleted. */
  "document.deleted": {
    workspaceId: string;
    documentId: string;
    dataRoomId: string | null;
    actor: ExtensionActor;
  };
  /** Version 2. A redacted file replaced the document's current one. */
  "document.redacted": {
    workspaceId: string;
    documentId: string;
    dataRoomId: string | null;
    previousVersionRef: ExtensionVersionRef | null;
    versionRef: ExtensionVersionRef;
    actor: ExtensionActor;
  };
  /**
   * Version 2. Who may see something changed: members' access, or a link's
   * viewer rules (its access lists).
   *
   * - Members' access: `userId` is the member whose access changed, or null
   *   when it may be several (for example a role change); `linkId` is null
   *   or absent.
   * - Viewer rules: `linkId` names the link, `scope` is the link's room or
   *   document, and `userId` is null (viewers are not members).
   *
   * Derived data (text, page images, findings) that depends on who may see
   * the scope should be checked again.
   */
  "access.changed": {
    workspaceId: string;
    scope:
      | { kind: "workspace" }
      | { kind: "data_room"; dataRoomId: string }
      | { kind: "document"; documentId: string };
    userId: string | null;
    /** Set when a link's viewer rules changed. */
    linkId?: string | null;
    actor: ExtensionActor;
  };
  /** Version 2. A sharing link was disabled. */
  "link.disabled": {
    workspaceId: string;
    linkId: string;
    documentId: string | null;
    dataRoomId: string | null;
    actor: ExtensionActor;
  };
  /** Version 2. A job was cancelled. */
  "job.cancelled": {
    jobId: string;
    type: string;
    workspaceId: string | null;
    attempts: number;
  };
  /** Version 2. A workspace's plan or subscription status changed. */
  "subscription.changed": {
    workspaceId: string;
    planId: ExtensionPlanId;
    status: ExtensionSubscriptionStatus;
    previousPlanId: ExtensionPlanId | null;
    previousStatus: ExtensionSubscriptionStatus | null;
    currentPeriodEndsAt: string | null;
  };
};

export type ExtensionHookPoint = keyof ExtensionHookPayloads;

export type ExtensionHookContext = {
  host: ExtensionBackgroundHost;
};

export type ExtensionHookHandler<Point extends ExtensionHookPoint> = (
  payload: Readonly<ExtensionHookPayloads[Point]>,
  context: ExtensionHookContext,
) => void | Promise<void>;

export type ExtensionServerHooks = {
  readonly [Point in ExtensionHookPoint]?: ExtensionHookHandler<Point>;
};

// ---------------------------------------------------------------------------
// 5. Job handlers, looked up by job type. The app's own types win.

/**
 * A step's result. A `retry` or `fail` code is stored on the job and shown
 * as its last error: lowercase letters, digits, `_` and `.`, starting with
 * a letter or digit, at most 64 characters (for example `service_unavailable`).
 * The runner stores any other code as `handler_crashed`.
 */
export type ExtensionJobStepResult =
  | { kind: "continue"; progress: unknown }
  | { kind: "done"; progress?: unknown }
  | { kind: "retry"; code: string }
  | { kind: "fail"; code: string };

export type ExtensionJobContext = {
  jobId: string;
  type: string;
  workspaceId: string | null;
  payload: unknown;
  /** Progress saved by the previous step, or null on the first step. */
  progress: unknown;
  /** 1 on the first attempt. */
  attempt: number;
  actor: ExtensionActor;
  /** Epoch milliseconds by which the step must return. */
  deadline: number;
  host: ExtensionBackgroundHost;
};

/** Version 2. What `onCancelled` gets: the job as it stopped. */
export type ExtensionJobCancelledContext = {
  jobId: string;
  type: string;
  workspaceId: string | null;
  payload: unknown;
  /** Progress saved by the last finished step, or null. */
  progress: unknown;
  actor: ExtensionActor;
  host: ExtensionBackgroundHost;
};

/** Version 2. What `canAccess` gets: a caller asking for the job. */
export type ExtensionJobAccessContext = {
  job: ExtensionJobView;
  payload: unknown;
  caller: ServiceCaller;
  host: ExtensionBackgroundHost;
};

export type ExtensionJobHandler = {
  runStep: (context: ExtensionJobContext) => Promise<ExtensionJobStepResult>;
  /**
   * Version 2. Runs once after the job is cancelled, to clean up. A
   * cancelled job saves no result. Errors are logged.
   */
  onCancelled?: (context: ExtensionJobCancelledContext) => Promise<void>;
  /**
   * Version 2. The add-on's own check before a caller reads or cancels the
   * job, on top of Core's workspace and access checks. False, or a throw,
   * refuses.
   */
  canAccess?: (context: ExtensionJobAccessContext) => Promise<boolean>;
};

// ---------------------------------------------------------------------------
// 6. Emails, looked up by id

export type ExtensionEmailContent = {
  subject: string;
  html: string;
  text: string;
};

export type ExtensionEmail = {
  render: (
    data: unknown,
  ) => ExtensionEmailContent | Promise<ExtensionEmailContent>;
};

// ---------------------------------------------------------------------------
// 7. Viewer text: `viewerMessages` on either manifest (see above)

// ---------------------------------------------------------------------------
// 8. Billing event handlers (version 2), looked up by event type

/**
 * A payment provider event Core has verified (signature checked). Core runs
 * its own work for the event first, then the add-on's handler.
 */
export type ExtensionBillingEvent = {
  id: string;
  /** For example `checkout.session.completed`. */
  type: string;
  /** Epoch seconds. */
  created: number;
  livemode: boolean;
  /** The workspace Core found in the event's metadata, or null. */
  workspaceId: string | null;
  /** The event's object as the provider sent it. Validate before use. */
  object: Readonly<Record<string, unknown>>;
};

export type ExtensionBillingEventContext = {
  host: ExtensionBackgroundHost;
};

/**
 * Handles one event type. A throw makes Core answer 500, so the provider
 * sends the event again: the handler must be safe to repeat.
 */
export type ExtensionBillingEventHandler = (
  event: Readonly<ExtensionBillingEvent>,
  context: ExtensionBillingEventContext,
) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Manifests

export type ExtensionManifestBase = {
  /** Lower-case letters, digits and "-". */
  id: string;
  apiVersion: ExtensionApiVersion;
  /** The add-on's Git revision. */
  revision: string;
  /** Paid feature keys the add-on implements, for example `audit_export`. */
  features: readonly string[];
  viewerMessages?: ExtensionViewerMessages;
};

/** Exported as `manifest` by the add-on's `server` entry. */
export type ServerExtensionManifest = ExtensionManifestBase & {
  routes?: readonly ExtensionRoute[];
  screens?: readonly ExtensionScreenDeclaration[];
  serverHooks?: ExtensionServerHooks;
  jobHandlers?: Readonly<Record<string, ExtensionJobHandler>>;
  emails?: Readonly<Record<string, ExtensionEmail>>;
  /** Version 2. Keyed by event type, for example `checkout.session.completed`. */
  billingEventHandlers?: Readonly<Record<string, ExtensionBillingEventHandler>>;
};

/** Exported as `manifest` by the add-on's `client` entry. */
export type ClientExtensionManifest = ExtensionManifestBase & {
  screens?: readonly ClientExtensionScreen[];
  slots?: ExtensionSlots;
};

/**
 * `dockosha-addon.json`, written by the add-on's build next to its built
 * `server.js` and `client.js`. `pnpm premium:link` copies the three into
 * `.premium/` and adds where they came from.
 */
export type ExtensionBuildManifest = {
  id: string;
  apiVersion: number;
  revision: string;
  features: readonly string[];
};
