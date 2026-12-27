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
 * Version 3 adds what AI features and connected assistants need: the files of
 * a folder, room or library in pages, one call that renames and moves a file,
 * drawn pages, phrase places, visits by day, rights checks, the billing
 * period, a name for the `agent` actor, audit entries for a whole workspace
 * with the add-on's own names, `/.well-known` answers, the hook
 * `workspace.deleted`, two slots, and `hiddenUntilEnabled` for every slot.
 *
 * Version 4 adds a panel beside the files, `app` for every client component
 * (moving in the app without loading a page), three slots (a row of the list
 * of rooms, a row of a list of files, and a document's redaction), and
 * `hiddenUntilAllowed`, `icon` and `aliases` for slot entries.
 *
 * This package holds types only, apart from `EXTENSION_API_VERSION`.
 */
import type { ComponentType, ReactNode } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Raise this on any change an existing add-on could break on. */
export const EXTENSION_API_VERSION = 4;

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
 *
 * Version 3: an agent has a `name` too, by the same rules, for example the
 * connected assistant's name. Its `ref` is `grant:<grantId>`.
 */
export type ServiceCallerActor =
  | { type: "member"; userId: string }
  | { type: "key"; ref: string; name?: string }
  | { type: "agent"; ref: string; name?: string };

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
 * manifest lists it. `enabled`: the server switch is on.
 * `allowed`: all three.
 *
 * The switch is the same for every workspace; the plan decides per workspace.
 * Ask for each workspace, on every request, and never keep the answer.
 */
export type ExtensionFeatureAccess = {
  eligible: boolean;
  installed: boolean;
  enabled: boolean;
  allowed: boolean;
  /**
   * Version 3: something could not be read, so a false may be wrong. Still no
   * access now, but "try again later" instead of "not open" or "not paid".
   */
  unreadable?: true;
};

export type ExtensionFeaturesHost = {
  /**
   * Fails closed: an unknown feature answers all false, and `allowed` is false
   * whenever something could not be read (`unreadable`).
   */
  access: (
    workspaceId: string,
    feature: string,
  ) => Promise<ExtensionFeatureAccess>;
};

// --- Rights (version 3) ----------------------------------------------------

/** One right of a member. `library` is the workspace's documents outside rooms. */
export type ExtensionRight =
  | { kind: "workspace.member" }
  | { kind: "workspace.owner" }
  | { kind: "library.read" }
  | { kind: "library.edit" }
  | { kind: "data_room.create" }
  | { kind: "data_room.read"; dataRoomId: string }
  | { kind: "data_room.edit"; dataRoomId: string };

export type ExtensionRightsService = {
  /**
   * Whether the caller's user has the right now. For deciding what to offer
   * or what to accept before any work; every other service checks the rights
   * it needs itself. A read right covers analytics, an edit right covers
   * renaming, moving and redacting. A room of another workspace and a missing
   * room answer `allowed: false`. 500 `SERVER_ERROR` when the right could not be
   * read: not a yes, and not a lasting no.
   */
  check: ServiceOperation<{ right: ExtensionRight }, { allowed: boolean }>;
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

/**
 * Version 3. The files one piece of work covers.
 * - `document`: one file.
 * - `documents`: up to 200 chosen files, from any place in the workspace.
 * - `folder`: a folder and every folder below it, in a room or the library.
 * - `data_room`: every file of a room.
 * - `library`: every file of the workspace outside rooms.
 */
export type ExtensionDocumentScope =
  | { kind: "document"; documentId: string }
  | { kind: "documents"; documentIds: readonly string[] }
  | { kind: "folder"; folderId: string }
  | { kind: "data_room"; dataRoomId: string }
  | { kind: "library" };

/**
 * Why a file has no pages to read.
 * - `type_not_read`: a type without pages, such as a video or a ZIP.
 * - `not_converted`: an Office, CSV or Markdown file without its PDF: still
 *   being converted, or the conversion failed.
 * - `too_large`: over the 100 MB reading limit (larger files can exist).
 * - `file_missing`: the database has no stored file for it.
 */
export type ExtensionScopeDocumentReason =
  "type_not_read" | "not_converted" | "too_large" | "file_missing";

/** One file of a scope, as it is now. */
export type ExtensionScopeDocument = {
  documentId: string;
  versionRef: ExtensionVersionRef;
  /** The file's name, with its ending. */
  title: string;
  /** The ending in lower case, without a dot, for example `pdf` or `docx`. */
  fileType: string;
  sizeBytes: number;
  /** Null for a file in the library. */
  dataRoomId: string | null;
  /** Null at the top level of its room or of the library. */
  folderId: string | null;
  /** Folder names from the top level down to the file; empty at the top. */
  folderPath: readonly string[];
  /** `readable`: text or a drawn page can be asked for. */
  status: "readable" | "not_readable";
  /** Set exactly when `status` is `not_readable`. */
  reason: ExtensionScopeDocumentReason | null;
  /**
   * Null when it is not known yet; the first `text.pageText` answer gives it.
   * A picture file (PNG, JPG, WebP) has one page.
   */
  pageCount: number | null;
};

/** Where a scope is, for a check before any file is read. */
export type ExtensionResolvedScope = {
  /** The scope's room; null for the library and for `documents`. */
  dataRoomId: string | null;
  /** The file's, folder's or room's name; null for the other two kinds. */
  name: string | null;
};

export type ExtensionListScopeInput = {
  scope: ExtensionDocumentScope;
  /** 1 to 500; defaults to 100. */
  limit?: number;
  /**
   * The `nextCursor` of the previous page of the same scope. A cursor of
   * another scope is refused (400 `INVALID_INPUT`).
   */
  cursor?: string | null;
};

/**
 * Version 3. One reviewed line: a new name, a new place, or both. The
 * expected values are the ones the person saw.
 */
export type ExtensionOrganizeDocumentInput = {
  documentId: string;
  versionRef: ExtensionVersionRef;
  /** The name with its ending, exactly as it was shown. */
  expectedTitle: string;
  /** Null for the top level. */
  expectedFolderId: string | null;
  /**
   * The new name, 1 to 200 characters. The file type's ending is kept, with
   * or without it here. Omitted: the name stays.
   */
  title?: string;
  /**
   * The new place, in the same room or in the library. Omitted: it stays.
   * - `folderId`: an existing folder; null for the top level.
   * - `newPath`: folder names from the top level down, 1 to 10 names of 1 to
   *   120 characters. A folder that already has the name there (ignoring
   *   case) is used, and only the missing ones are made.
   */
  folder?: { folderId: string | null } | { newPath: readonly string[] };
};

/**
 * Refusals of `documents.organize`. Nothing was changed and no folder was made.
 * - 400 `INVALID_INPUT` (also when neither `title` nor `folder` is given),
 *   400 `INVALID_NAME`.
 * - 403 `FORBIDDEN`: the caller may see the file but not edit there.
 * - 404 `NOT_FOUND`: the file or the target folder is missing, elsewhere, or
 *   not visible to the caller.
 * - 409 `VERSION_CHANGED`: the file was replaced or redacted.
 * - 409 `NAME_CHANGED`, `FOLDER_CHANGED`: it was renamed or moved since.
 * - 409 `DOCUMENT_NAME_TAKEN`: another file there has the name.
 * - 409 `DOCUMENT_PROCESSING`, `DELETION_IN_PROGRESS`.
 * - 400 `TOO_MANY_FOLDERS`: the room or the library would have more than
 *   1,000 folders. Existing folders can still be used.
 */
export type ExtensionOrganizeErrorCode =
  | "INVALID_INPUT"
  | "INVALID_NAME"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VERSION_CHANGED"
  | "NAME_CHANGED"
  | "FOLDER_CHANGED"
  | "DOCUMENT_NAME_TAKEN"
  | "DOCUMENT_PROCESSING"
  | "DELETION_IN_PROGRESS"
  | "TOO_MANY_FOLDERS"
  | "SERVER_ERROR";

export type ExtensionDocumentsService = {
  /**
   * Version 3. The files of a scope that the caller may read now, in pages
   * ordered by document id. Access is checked again for every page, and files
   * that are being deleted are left out.
   *
   * A `document`, `folder` or `data_room` that is missing or closed to the
   * caller answers 404 `NOT_FOUND`. In `documents`, such files are left out
   * without a word, so compare the ids. `library` needs the read right for
   * the workspace's documents (else 403 `FORBIDDEN`). An empty scope answers
   * an empty page. A page can hold fewer files than `limit`, even none; only
   * `nextCursor: null` ends the list. Every page repeats `scope`; ask with
   * `limit: 1` to learn a folder's room first. The list reads the database
   * only, no file.
   */
  listScope: ServiceOperation<
    ExtensionListScopeInput,
    {
      scope: ExtensionResolvedScope;
      page: ServicePage<ExtensionScopeDocument>;
    }
  >;
  /**
   * Version 3. Renames and moves one file in one step: both changes or none.
   * Needs the edit right for the file's room or for the library. New folders
   * are made in the same step. Refusals: `ExtensionOrganizeErrorCode`.
   *
   * Safe to repeat: when the file already has the new name and place, the
   * answer is `changed: false`, before the expected name and folder are
   * compared.
   */
  organize: ServiceOperation<
    ExtensionOrganizeDocumentInput,
    {
      document: ExtensionDocument;
      changed: boolean;
      /** The folders this call made, from the top down. */
      createdFolders: readonly ExtensionFolder[];
    }
  >;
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

// --- Visits by day (version 3) ----------------------------------------------

export type ExtensionAnalyticsVisitPage = {
  /** One-based, as the analytics screen shows pages. */
  pageNumber: number;
  views: number;
  timeMs: number;
};

/** What one visitor did with one file on one day. */
export type ExtensionAnalyticsVisit = {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  /**
   * One person (one email) has one id on every link, file and day of the
   * workspace. It is not the id of `visitors`.
   */
  viewerKey: string;
  /** Shown to members only. Never pass it to a model or to an assistant. */
  email: string;
  documentId: string;
  views: number;
  downloads: number;
  /** Time on the whole file that day. */
  timeMs: number;
  /** The pages seen, ascending; empty for a file without pages. */
  pages: readonly ExtensionAnalyticsVisitPage[];
};

export type ExtensionAnalyticsVisitsInput = ExtensionAnalyticsPeriod & {
  scope:
    | {
        kind: "document";
        documentId: string;
        /** As in `ExtensionDocumentAnalyticsInput`; `current` by default. */
        versions?: "current" | "all" | null;
      }
    /** Every file of the room, every version, as the room's screen counts. */
    | { kind: "data_room"; dataRoomId: string };
  /** 1 to 500 visits; defaults to 100. */
  limit?: number;
  cursor?: string | null;
};

export type ExtensionAnalyticsVisitsData = {
  /** Ordered by day (oldest first), then visitor, then file. */
  page: ServicePage<ExtensionAnalyticsVisit>;
  /**
   * Visitors in the period whose identity the screen does not show. They are
   * in no visit. One without an email counts once for each link and browser.
   */
  hiddenVisitors: number;
  /**
   * Days of the period (`YYYY-MM-DD`, ascending) with nothing recorded. That
   * is no sign of missing interest: the app cannot tell "nobody came" from
   * "not recorded".
   */
  daysWithoutData: readonly string[];
};

export type ExtensionAnalyticsVisitsService = {
  /**
   * Who read what on which day, only for visitors the analytics screen shows
   * by email; the numbers add up to the screen's. Needs the read right for
   * the file or room (else 404 `NOT_FOUND`). Bots are never recorded.
   * `hiddenVisitors` and `daysWithoutData` are the same on every page. With
   * nothing recorded at all, `dataAvailable` is false; with hidden visitors
   * only, it is true and the page is empty.
   */
  visits: ServiceOperation<
    ExtensionAnalyticsVisitsInput,
    { analytics: ExtensionAnalyticsAnswer<ExtensionAnalyticsVisitsData> }
  >;
};

// --- Page text and page images ---------------------------------------------

/**
 * Refusals of a call that opens a document's file (`text`, `pagePicture`,
 * `pageImages`), next to the general ones.
 * - 409 `VERSION_CHANGED`: the file is no longer the version asked for, or it
 *   changed while it was read.
 * - 410 `FILE_MISSING`: the stored file is gone. Trying again does not help.
 * - 413 `DOCUMENT_TOO_LARGE`: over 100 MB.
 * - 502 `ENGINE_FAILED`, 503 `RENDITION_UNAVAILABLE` (storage does not
 *   answer), 504 `TIMEOUT` (after 90 seconds): worth another try.
 */
export type ExtensionReadErrorCode =
  | "VERSION_CHANGED"
  | "FILE_MISSING"
  | "DOCUMENT_TOO_LARGE"
  | "ENGINE_FAILED"
  | "RENDITION_UNAVAILABLE"
  | "TIMEOUT";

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
  /**
   * Visible text only: invisible text and text outside the page are left out.
   * Lines end in "\n". Version 3: Arabic and Hebrew stand in reading order.
   */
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
      /** Pages in the document, not only in this answer. */
      pageCount: number;
      pages: readonly ExtensionPageText[];
      /**
       * Version 3. The page to go on from when `maxBytes` cut the answer
       * short; null when every page asked for is here.
       */
      nextPage: number | null;
    }
  | {
      status: Exclude<ExtensionDocumentReadStatus, "ok" | "image_only_pages">;
    };

export type ExtensionPageTextInput = {
  documentId: string;
  /** Version 3. Refuse (409 `VERSION_CHANGED`) when it is not the current one. */
  versionRef?: ExtensionVersionRef;
  /**
   * Zero-based, inclusive. Omitted: every page. Version 3: without `to`,
   * through the last page. A page past the end is refused (400).
   */
  pages?: { from: number; to?: number };
  /**
   * Version 3. The most bytes `pages` may take as JSON in UTF-8: 65,536 to
   * 4,194,304. The answer holds as many whole pages as fit, at least one, and
   * `nextPage`. A single page over the limit comes without text and with the
   * reason `too_complex`. Omitted: no limit.
   */
  maxBytes?: number;
  /**
   * Version 3. Read those of the pages again that failed before (`damaged`,
   * `too_complex`) instead of answering the stored failure. Default false.
   */
  retry?: boolean;
};

/** Version 3. A phrase to find in the visible text of one page. */
export type ExtensionPhraseQuery = {
  /** Zero-based. */
  pageIndex: number;
  /** 1 to 500 characters, on one line or over several. */
  text: string;
};

/** The part of a found phrase on one line. */
export type ExtensionPhraseLine = {
  /** The full letters, for showing. */
  area: ExtensionPageRegion;
  /** Narrower: redacts this phrase and not the lines around it. */
  redactArea: ExtensionPageRegion;
};

export type ExtensionPhraseMatch = {
  /** Position in the request's `phrases`. */
  index: number;
  pageIndex: number;
  /**
   * The page's own reason. When set, the phrase may be on the page although
   * `places` is empty.
   */
  reason: ExtensionPageReadReason | null;
  /** Every place it stands, with one entry for each line; empty if not found. */
  places: ReadonlyArray<{ lines: readonly ExtensionPhraseLine[] }>;
};

export type ExtensionPhrasesAnswer =
  | {
      status: "ok";
      versionRef: ExtensionVersionRef;
      /** One entry for each phrase, in the order asked for. */
      phrases: readonly ExtensionPhraseMatch[];
    }
  | {
      status: Exclude<ExtensionDocumentReadStatus, "ok" | "image_only_pages">;
    };

export type ExtensionTextService = {
  /**
   * Text of the current version's permitted rendition: a PDF itself, or the
   * PDF made from an Office file. Access is checked before and after reading.
   * The text is stored for the version, so a second call opens no file.
   * Refusals: `ExtensionReadErrorCode`.
   *
   * Version 3: a picture file (PNG, JPG, WebP) answers `image_only_pages`
   * with one page without text, reason `scan`.
   */
  pageText: ServiceOperation<
    ExtensionPageTextInput,
    { text: ExtensionPageTextAnswer }
  >;
  /**
   * Version 3. Where up to 200 phrases stand on their pages. Opens the file on
   * every call. A page past the end is refused (400). Arabic and Hebrew words
   * are not found, only numbers and Latin letters between them. Refusals:
   * `ExtensionReadErrorCode`.
   */
  findPhrases: ServiceOperation<
    {
      documentId: string;
      versionRef: ExtensionVersionRef;
      phrases: readonly ExtensionPhraseQuery[];
    },
    { found: ExtensionPhrasesAnswer }
  >;
};

// --- Page pictures (version 3) ----------------------------------------------

/** Why no complete picture of a page can be made. */
export type ExtensionPagePictureRefusal =
  "damaged" | "too_complex" | "unsupported";

export type ExtensionPagePictureAnswer =
  | {
      status: "ok";
      contentType: "image/jpeg";
      /** At most 3 MiB (3,145,728 bytes), so under 4.5 MB as base64 too. */
      bytes: Uint8Array;
      versionRef: ExtensionVersionRef;
      pageIndex: number;
    }
  | { status: "refused"; reason: ExtensionPagePictureRefusal }
  | {
      status:
        | "not_accessible"
        | "stale_version"
        | "engine_unsupported"
        | "unsupported_format"
        | "not_converted";
    };

export type ExtensionPagePictureService = {
  /**
   * One page drawn as a reader sees it, at 200 dpi and at most 3,400 pixels
   * on the long side. What is covered, cut off or outside the page is not in
   * the picture. Works for the permitted rendition and for picture files (PNG,
   * JPG, WebP; page 0, up to 50 million pixels, turned as the camera held it).
   *
   * Access and `versionRef` are checked before and after drawing. A page that
   * takes over 20 seconds or crashes the engine is `refused` with
   * `too_complex`. The app draws two pages at a time; more wait inside the
   * call's 90 seconds, so ask for at most two at once. Refusals:
   * `ExtensionReadErrorCode`, 404 `PAGE_NOT_FOUND`, 500 `DRAWING_FAILED`.
   */
  read: ServiceOperation<
    {
      documentId: string;
      versionRef: ExtensionVersionRef;
      /** Zero-based. */
      pageIndex: number;
    },
    { picture: ExtensionPagePictureAnswer }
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

/**
 * Version 3. What made the suggestions; the review names it. `ai`: DocKosha
 * AI. `synthetic`: test data.
 */
export type ExtensionRedactionSuggestionSource = "ai" | "synthetic";

export type ExtensionRedactionService = {
  /**
   * Stores suggestions for a person to review in the redaction studio.
   * Nothing is removed until they approve it there. Needs the edit right.
   *
   * Refusals: 409 `VERSION_CHANGED` when `versionRef` is not the document's
   * current one; version 3: 400 `PAGE_OUT_OF_RANGE` when a suggestion or an
   * unchecked page is past the end. Then nothing is stored.
   * Version 3 opens the file to count its pages, so a call can take up to 90
   * seconds, and refuses when that fails: 409 `NOT_CONVERTED`, 422
   * `UNSUPPORTED_FORMAT`, 503 `PAGE_COUNT_UNKNOWN` or an
   * `ExtensionReadErrorCode`. Also 409 `REQUEST_KEY_REUSED` for a known key
   * with other suggestions, and 409 `DOCUMENT_DELETION_IN_PROGRESS`.
   *
   * An add-on cannot apply suggestions. When an approved area touches a
   * picture, the app asks the reviewer to confirm that the whole picture goes.
   */
  submitSuggestions: ServiceOperation<
    {
      documentId: string;
      versionRef: ExtensionVersionRef;
      /** Version 3. */
      source: ExtensionRedactionSuggestionSource;
      /** At most 800. May be empty only with `uncheckedPages`. */
      suggestions: readonly ExtensionRedactionSuggestionInput[];
      /**
       * Version 3. Zero-based pages nothing was looked for on, such as scans.
       * The review lists them first, so nobody takes them for clean.
       */
      uncheckedPages?: readonly number[];
      /** 1 to 200 characters; the same key returns the first set. */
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
  /** Version 3. */
  readonly rights: ExtensionRightsService;
  readonly rooms: ExtensionRoomsService;
  readonly folders: ExtensionFoldersService;
  readonly documents: ExtensionDocumentsService;
  readonly links: ExtensionLinksService;
  readonly linkAccess: ExtensionLinkAccessService;
  readonly analytics: ExtensionAnalyticsService &
    ExtensionAnalyticsVisitsService;
  readonly text: ExtensionTextService;
  /** Version 3. */
  readonly pagePicture: ExtensionPagePictureService;
  readonly pageImages: ExtensionPageImagesService;
  readonly inventory: ExtensionInventoryService;
  readonly redaction: ExtensionRedactionService;
};

// --- Current versions (version 3) -------------------------------------------

/**
 * For cleaning up data an add-on derived from documents. It has no caller and
 * says nothing about access: use it only for documents the add-on already
 * holds data of, and never to decide what somebody may see.
 */
export type ExtensionDocumentVersionsHost = {
  /**
   * The current version of up to 1,000 documents of one workspace. A document
   * that is deleted, being deleted or elsewhere is left out of `documents`.
   * `workspaceExists: false` means that the workspace is gone.
   *
   * On `ok: false` nothing is known. Never delete anything because of it.
   */
  current: (input: {
    workspaceId: string;
    documentIds: readonly string[];
  }) => Promise<
    ServiceResult<{
      workspaceExists: boolean;
      documents: ReadonlyArray<{
        documentId: string;
        versionRef: ExtensionVersionRef;
      }>;
    }>
  >;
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
 * members, user groups, workspaces). An add-on row therefore never shows as a
 * Core action. Core adds `addon: <add-on id>` to the metadata.
 *
 * Version 3: the audit log of the whole workspace lists these rows too, under
 * the names the manifest gives them in `auditActions`.
 */
export type ExtensionAuditRecordInput = {
  /** Lowercase snake_case, for example `api_key_created`. */
  eventType: string;
  /** Lowercase snake_case, for example `api_keys`. */
  resourceType: string;
  resourceId?: string | null;
  documentId?: string | null;
  dataRoomId?: string | null;
  /**
   * Version 3. The name of the thing the entry is about, for example a
   * connection's name; the log shows it and keeps it. At most 200 characters;
   * a longer one is cut. Never a file's name: every reader of the log sees it.
   */
  resourceName?: string | null;
  /** Never secrets, passwords or document content. At most 16 KiB of JSON. */
  metadata?: ExtensionJsonObject;
};

/**
 * Version 3. An entry about the workspace itself. It names no file and no
 * room, so nothing about them is checked or shown.
 */
export type ExtensionWorkspaceAuditInput = Omit<
  ExtensionAuditRecordInput,
  "documentId" | "dataRoomId"
> & {
  workspaceId: string;
  /**
   * Who did it. The `name` of a key, an agent or a system part is saved with
   * the entry. `ref` of a system part names it in the add-on, for example
   * `daily_check`: letters, digits, ".", "_" and "-", at most 64 characters.
   */
  actor: ServiceCallerActor | { type: "system"; ref: string; name: string };
};

export type ExtensionAuditHost = {
  /**
   * Records one audit row in `caller.workspaceId`, under `caller.actor`.
   * The caller's user must be a member of the workspace; a `dataRoomId` or
   * `documentId` must be one the user may read.
   */
  record: ServiceOperation<ExtensionAuditRecordInput, object>;
  /**
   * Version 3. Records one row for a workspace, without a file or a room.
   * The actor need not be a member any more: an entry about work that ended
   * because somebody left can still name them. It grants nothing and shows
   * nothing. 404 `NOT_FOUND` when the workspace is gone.
   */
  recordForWorkspace: (
    input: ExtensionWorkspaceAuditInput,
  ) => Promise<ServiceResult>;
};

/**
 * Version 3. The name of one kind of audit entry the add-on writes, for the
 * audit log and its export. Listed in the manifest, so the app itself holds
 * no text about an add-on's features. An entry without a name here shows its
 * event type in plain words.
 */
export type ExtensionAuditAction = {
  /** The entry's `eventType`. */
  eventType: string;
  /** What happened, in the past tense: "Exported the report". 1 to 80 characters. */
  label: string;
  /** The entry's `resourceType`. */
  resourceType: string;
  /** What it is about: "Report". 1 to 80 characters. */
  resourceLabel: string;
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
 * Version 3. Where a workspace stands with its paid plan.
 * - `none`: never paid (the Free plan, a trial that ended, a first payment
 *   that was not finished).
 * - `trial`: a trial that has not ended.
 * - `active`: paid and inside its period, or up to 7 days after its stored
 *   end while the message about the renewal is late.
 * - `late`: a payment is overdue, or those 7 days are over without news. It
 *   can still become `active` again. `readForWorkspace` with `currentPeriod`
 *   also says so when the provider calls the plan inactive and the message
 *   about it is still on its way.
 * - `ended`: a paid plan that is over for good. Only a new one brings the
 *   workspace back.
 */
export type ExtensionPlanStanding =
  "none" | "trial" | "active" | "late" | "ended";

/**
 * Version 3. Whether the stored paid period is the one that runs now.
 * - `current`: it is. A renewed plan has its new period as soon as the payment
 *   provider says the plan is active; the invoice can follow later.
 * - `unknown`: the plan counts as active, but its stored period is over or was
 *   never stored, because the message about the renewal is late. Nothing that
 *   counts by period may start then, and nothing else may be used up in its
 *   place: try again. See `currentPeriod` of `readForWorkspace`.
 * - `none`: nothing counts by period: the plan is not `active`, it was given
 *   by hand without dates, or the app stores no dates.
 */
export type ExtensionPeriodState = "current" | "unknown" | "none";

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
  /**
   * Active, paid and inside its period, with 7 days of grace after the stored
   * end (version 3). A trial is never paid. Same as `standing: "active"`.
   */
  paidActive: boolean;
  /** A trial that has not ended yet. */
  trialActive: boolean;
  trialEndsAt: string | null;
  currentPeriodEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
  /** Version 3. */
  standing: ExtensionPlanStanding;
  /**
   * Version 3. The paid period as the payment provider has it: a month or, on
   * a yearly plan, a year. ISO timestamps, both set or both null. Null without
   * a paid plan, and while the dates are not known: then nothing that counts
   * by period may start. During the 7 days of grace `periodEndsAt` is past.
   */
  periodStartedAt: string | null;
  periodEndsAt: string | null;
  /** Version 3. Whether these dates are the period that runs now. */
  periodState: ExtensionPeriodState;
  /**
   * Version 3. The trial is over and the plan is active, but the first payment
   * is not known yet. The provider collects it about an hour later, also from
   * somebody without a card. Give nothing that costs money until then. Only
   * `readForWorkspace` with `currentPeriod` asks the provider, so it can stay
   * true elsewhere until somebody asked. Never true for a renewal.
   */
  firstPaymentDue: boolean;
  /**
   * Version 3. The plan's normal price for one month in whole US cents: on a
   * yearly plan the discounted yearly price divided by 12. Without discount
   * codes and tax. Null for the Free plan.
   */
  monthlyPriceCents: number | null;
  /**
   * Version 3. The plan can buy extras with a one-time checkout now. The
   * buyer must also be the workspace's owner, which `createOneTimeCheckout`
   * checks.
   */
  canPurchase: boolean;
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
   * Version 3. The same without a caller, for work no member asked for (a
   * daily check, a hook). Never show it to somebody without checking who they
   * are. 503 `SERVICE_UNAVAILABLE` when it cannot be read: then nothing is
   * known, so do not treat the plan as ended.
   *
   * With `currentPeriod`, a stored period that is over and a first payment
   * that is due are read from the payment provider first, on every call until
   * they are known. That can take some seconds.
   */
  readForWorkspace: (
    workspaceId: string,
    options?: { currentPeriod?: boolean },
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
  /** Version 3: current versions of documents the add-on holds data of. */
  readonly documentVersions: ExtensionDocumentVersionsHost;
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

/**
 * Version 3. Public documents under `/.well-known/`, which other programs
 * fetch by a fixed name. The host has no session members: the answer must be
 * the same for everybody. Build addresses from the app's configured address,
 * never from the request, because a workspace's own domain can reach it too.
 */
export type ExtensionWellKnownContext = {
  /** The segments after /.well-known/. */
  path: readonly string[];
  host: ExtensionBackgroundHost;
};

/**
 * Answers a GET (and HEAD). The app answers OPTIONS itself and lets any
 * website read the answer (`Access-Control-Allow-Origin: *`). Answer 404
 * while the feature behind it is off.
 */
export type ExtensionWellKnownHandler = (
  request: Request,
  context: ExtensionWellKnownContext,
) => Response | Promise<Response>;

// ---------------------------------------------------------------------------
// What every client component gets beside its own props

/** Version 4. A room, folder or document with the name the member sees. */
export type ExtensionNamed = {
  id: string;
  name: string;
};

/** Version 4. A place on a page to mark, for example the words of a quote. */
export type ExtensionPageMark = {
  /** Zero-based. */
  pageIndex: number;
  area: ExtensionPageRegion;
};

export type ExtensionOpenDocumentInput = {
  documentId: string;
  /** The room the document is in; null for the library. */
  dataRoomId: string | null;
  /** Counts from 1. A page past the end opens the last one. */
  pageNumber?: number;
  /**
   * The app opens the page at once and draws the marks when they arrive. An
   * empty list, a rejected promise or another file by then: no mark, no error.
   */
  marks?: Promise<readonly ExtensionPageMark[]>;
};

/**
 * Version 4. Moves around in the app. Slot entries, screens and the panel get
 * it as `app`: one object that stays the same, so it can stand in an effect's
 * dependencies. The app checks access on every page it opens.
 */
export type ExtensionApp = {
  /** Opens a path of the app, for example `/documents`, without a page load. */
  navigate: (path: string, options?: { replace?: boolean }) => void;
  /**
   * Opens a document beside the panel. Each call goes to the page again, also
   * when the document is open already. Closes a panel that covers the screen.
   */
  openDocument: (input: ExtensionOpenDocumentInput) => void;
  /**
   * Opens the add-on's panel, or hands an open one a new `request`. Without a
   * panel it does nothing. Right after `navigate` or `openDocument` it opens
   * on the page that comes.
   */
  openPanel: (request?: ExtensionJsonObject) => void;
  closePanel: () => void;
};

/**
 * Version 4. A small picture before a label. Draw it in `currentColor`, take
 * the size from `className`, and hide it from screen readers.
 */
export type ExtensionIcon = ComponentType<{ className?: string }>;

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
  /** Version 4. */
  app: ExtensionApp;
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

/** Version 3. Controls on the list of data rooms. */
export type DataRoomsActionsSlotContext = {
  workspaceId: string;
  /** Whether the member may create rooms, as the screen knows it. */
  canCreate: boolean;
};

/**
 * Version 3. Controls above a list of documents: one folder (or the top
 * level) of a room or of the library.
 */
export type DocumentsListActionsSlotContext = {
  workspaceId: string;
  /** Null for the library. */
  dataRoomId: string | null;
  /** The open folder; null at the top level. */
  folderId: string | null;
  /** The documents the person has chosen in the list; never folders. */
  selectedDocumentIds: readonly string[];
  /**
   * Documents whose upload finished in this tab since this place was opened,
   * in the order they finished. Empty again in another folder or after a
   * reload.
   */
  uploadedDocumentIds: readonly string[];
  /** Whether the member may edit here, as the screen knows it. */
  canEdit: boolean;
  /** Reads the list again; call it after the control changed files or folders. */
  refresh: () => void;
};

/**
 * Version 4. One room in the list of data rooms. Each room can be drawn twice,
 * as a card and as a table row, and only one of them is on the screen.
 */
export type DataRoomsRowActionsSlotContext = {
  workspaceId: string;
  item: ExtensionNamed & { kind: "data_room" };
};

/**
 * Version 4. One file or folder in a list of documents, drawn as a card and as
 * a table row like a room. The entry gets no clicks from the row and the row
 * none from the entry.
 */
export type DocumentsRowActionsSlotContext = {
  workspaceId: string;
  /** The room the list belongs to; null for the library. */
  dataRoomId: string | null;
  item: ExtensionNamed & { kind: "document" | "folder" };
};

/**
 * What the app's redaction dialog shows below its title.
 * `start`: what the person reads and decides before the work.
 * `working`: how far the work is.
 * `review`: the document with the marked places beside the suggestions.
 */
export type ExtensionRedactionReviewView =
  | { kind: "start"; content: ReactNode }
  | { kind: "working"; content: ReactNode }
  | {
      kind: "review";
      /**
       * Which suggestions: the `requestKey` they were submitted with
       * (`services.redaction.submitSuggestions`), or null for the newest set.
       * The dialog reads them again when this changes. Suggestions for an
       * older version of the file are shown as such and cannot be applied.
       */
      requestKey: string | null;
      /**
       * Shown above the suggestions, for example places that were found but
       * not marked. The dialog itself names the pages that were not checked.
       */
      notes?: ReactNode;
    };

/**
 * Version 4. The app's own dialog for reviewing redaction suggestions on the
 * open document. Approving, rejecting, applying, every safety question and
 * the way to redact by hand are the app's, by the same server rules as on the
 * redaction page. It can only be drawn inside `document.redaction-actions`.
 */
export type ExtensionRedactionReviewDialogProps = {
  open: boolean;
  /**
   * Asks to open or close. Called with false when the person closes the dialog
   * and after the approved places were applied (after `onApplied`). It does
   * not close while the app saves.
   */
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Stands before the title. */
  icon?: ExtensionIcon;
  /** One or two sentences below the title. */
  introduction?: ReactNode;
  view: ExtensionRedactionReviewView;
  /** The new version is stored and the page behind the dialog loads it. */
  onApplied?: (applied: { setId: string }) => void;
};

/** Version 4. Controls below "Redact Document" on a document's screen. */
export type DocumentRedactionActionsSlotContext = {
  workspaceId: string;
  document: ExtensionNamed;
  dataRoomId: string | null;
  /**
   * Whether the member may edit the document and it has a PDF to redact now.
   * When false, show nothing.
   */
  canRedact: boolean;
  /** The app's page for redacting by hand, for `app.navigate`. */
  redactionPath: string;
  RedactionReviewDialog: ComponentType<ExtensionRedactionReviewDialogProps>;
};

/**
 * Every slot id and the context its host screen passes in. Every context has
 * the `workspaceId`. The other values only shape what a control shows: the
 * routes it calls check the member's rights again.
 */
export type ExtensionSlotContexts = {
  "audit-log.actions": AuditLogActionsSlotContext;
  "settings.tabs": SettingsTabsSlotContext;
  "data-room.actions": DataRoomActionsSlotContext;
  "document.actions": DocumentActionsSlotContext;
  "data-rooms.actions": DataRoomsActionsSlotContext;
  "documents.list-actions": DocumentsListActionsSlotContext;
  "data-rooms.row-actions": DataRoomsRowActionsSlotContext;
  "documents.row-actions": DocumentsRowActionsSlotContext;
  "document.redaction-actions": DocumentRedactionActionsSlotContext;
};

export type ExtensionSlotId = keyof ExtensionSlotContexts;

export type ExtensionSlotProps<Id extends ExtensionSlotId> = {
  context: ExtensionSlotContexts[Id];
  /** Version 4. */
  app: ExtensionApp;
};

export type ExtensionSlotEntry<Id extends ExtensionSlotId> = {
  /**
   * Paid feature the control belongs to; the host screen may gate on it. The
   * gate shows a member who is not the owner a note instead of the control,
   * so leave it out for a control every member may use.
   */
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
   * A paid feature's key: the app leaves the entry out, for every member and
   * without a note, until that feature is installed and switched on for this
   * workspace (`enabled` in `ExtensionFeatureAccess`). It does not look at the
   * workspace's plan. Also left out while the app asks, and when it cannot
   * tell. Version 2: `settings.tabs` only. Version 3: every slot.
   */
  hiddenUntilEnabled?: string;
  /**
   * Version 4. Like `hiddenUntilEnabled`, but the workspace's plan must
   * include the feature too (`allowed` in `ExtensionFeatureAccess`).
   */
  hiddenUntilAllowed?: string;
  /** Version 4. A tab's icon. Only `settings.tabs` draws it. */
  icon?: ExtensionIcon;
  /**
   * Version 4, `settings.tabs` only. Old ids that open this tab, so
   * `?tab=addon-<old id>` still leads somewhere. The app leaves the address as
   * it is until the person changes the tab, so the tab can read which id it
   * was. A tab's own id comes before another tab's alias.
   */
  aliases?: readonly string[];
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
// The panel: one component of the add-on beside the app's pages (version 4)

/**
 * Where the person is. All three null: the library, at its top. In a room,
 * `folder` is the open folder or null at the top. On a document's page
 * `document` is set, and `folder` is the folder the document lies in when the
 * page knows it.
 */
export type ExtensionPlace = {
  dataRoom: ExtensionNamed | null;
  folder: ExtensionNamed | null;
  document: ExtensionNamed | null;
  /**
   * How the person came here. `panel`: through `app.openDocument` or
   * `app.navigate`, or with Back or Forward to a page they had reached so.
   * `person`: every other way, such as a click in the app or a link.
   */
  reached: "person" | "panel";
};

/**
 * Where the panel stands. `side`: beside the page. `document`: in the right
 * column of a document's page, as one of its tabs. `cover`: over the whole
 * screen, on small ones.
 */
export type ExtensionPanelDock = "side" | "document" | "cover";

export type ExtensionPanelProps = {
  /** The workspace the open place belongs to. */
  workspaceId: string;
  /**
   * Null on a page without a place of its own, such as the list of data rooms,
   * and for a moment while a page still loads its names.
   */
  place: ExtensionPlace | null;
  /**
   * Grows after files were uploaded, replaced, deleted, moved or renamed, or
   * folders changed, in this tab. Ask again what is there when it changes.
   */
  filesChanged: number;
  /**
   * What the last `app.openPanel(request)` asked for, null when it asked for
   * nothing. A new object for each call, so the same request twice shows. Null
   * again when the person goes to another place by hand. The app itself asks
   * only with `{ documentId }`: the person pressed the panel's tab on the page
   * of this document.
   */
  request: ExtensionJsonObject | null;
  dock: ExtensionPanelDock;
  app: ExtensionApp;
};

/**
 * The app gives the panel its place, width, name for screen readers and the
 * focus when it opens. The panel fills that place, scrolls inside itself and
 * draws its own head with a close button (`app.closePanel`). While it is open
 * its state stays when the person moves inside one data room, or inside the
 * library. Another room, the library or another workspace starts a new
 * component, so nothing of one is drawn in the other. Closing the panel removes
 * the component, and so do the add-on's own screens.
 */
export type ExtensionPanel = {
  /** Letters, digits, ".", "_" and "-". */
  id: string;
  /** Its name, and the text of its tab on a document's page. */
  label: string;
  icon?: ExtensionIcon;
  /** As for a slot entry. */
  hiddenUntilEnabled?: string;
  component: ComponentType<ExtensionPanelProps>;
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
  /**
   * Version 3. The workspace is gone, with everything in it. Core's rows, and
   * the add-on's rows that hang on the workspace, no longer exist when this
   * runs, so use only the payload.
   *
   * Unlike the other hooks, Core repeats it from its clean-up job until the
   * handler succeeds, so the handler must be safe to repeat and must throw
   * when it could not finish. It runs for each workspace that goes with an
   * account too.
   */
  "workspace.deleted": {
    workspaceId: string;
    actor: ExtensionActor;
  };
  /**
   * A workspace's plan, its status or its paid period changed, as stored
   * after a message from the payment provider (sent since version 3). Best
   * effort and possibly more than once: read `billing.readForWorkspace` for
   * the state now. Time passing sends nothing.
   */
  "subscription.changed": {
    workspaceId: string;
    planId: ExtensionPlanId;
    status: ExtensionSubscriptionStatus;
    /** Version 3. */
    standing: ExtensionPlanStanding;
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
  /**
   * Version 3. Names for the add-on's audit entries. Give both entries the
   * same list: the screen reads the client's, exports the server's.
   */
  auditActions?: readonly ExtensionAuditAction[];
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
  /**
   * Version 3. Keyed by the path after /.well-known/, for example
   * `oauth-authorization-server`: literal segments separated by "/", matched
   * exactly. A file the app itself serves there comes first.
   */
  wellKnown?: Readonly<Record<string, ExtensionWellKnownHandler>>;
};

/** Exported as `manifest` by the add-on's `client` entry. */
export type ClientExtensionManifest = ExtensionManifestBase & {
  screens?: readonly ClientExtensionScreen[];
  slots?: ExtensionSlots;
  /** Version 4. A malformed one is dropped, and the rest loads. */
  panel?: ExtensionPanel;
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
