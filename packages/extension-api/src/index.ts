/**
 * The public contract between DocKosha and an optional add-on.
 *
 * DocKosha builds and runs without an add-on. When one is linked, it gives
 * the app two entry points, `server` and `client`, and each exports one
 * `manifest`. The app checks `manifest.apiVersion` against
 * `EXTENSION_API_VERSION` and ignores the add-on when they differ.
 *
 * This package holds types only, apart from `EXTENSION_API_VERSION`.
 */
import type { ComponentType } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Raise this on any change an existing add-on could break on. */
export const EXTENSION_API_VERSION = 1;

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
// 1. Routes, served under /api/x/<path>

export type ExtensionHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type ExtensionRouteContext = {
  /** Values of the `:name` segments in the route's path. */
  params: Readonly<Record<string, string>>;
  /** The request's segments after /api/x/. */
  path: readonly string[];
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

/** Every slot id and the context its host screen passes in. */
export type ExtensionSlotContexts = {
  "audit-log.actions": AuditLogActionsSlotContext;
};

export type ExtensionSlotId = keyof ExtensionSlotContexts;

export type ExtensionSlotProps<Id extends ExtensionSlotId> = {
  context: ExtensionSlotContexts[Id];
};

export type ExtensionSlotEntry<Id extends ExtensionSlotId> = {
  /** Paid feature the control belongs to; the host screen may gate on it. */
  feature?: string;
  component: ComponentType<ExtensionSlotProps<Id>>;
};

export type ExtensionSlots = {
  readonly [Id in ExtensionSlotId]?: ExtensionSlotEntry<Id>;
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

export type ExtensionJobHandler = {
  runStep: (context: ExtensionJobContext) => Promise<ExtensionJobStepResult>;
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
