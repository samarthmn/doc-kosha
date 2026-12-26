import "server-only";

import type {
  ExtensionBackgroundHost,
  ExtensionBillingEvent,
  ExtensionEmail,
  ExtensionEmailContent,
  ExtensionHookPayloads,
  ExtensionHookPoint,
  ExtensionHttpMethod,
  ExtensionJobHandler,
  ExtensionRoute,
  ExtensionRoutePrefix,
  ExtensionScreenDeclaration,
  ExtensionViewerLanguage,
  ServerExtensionManifest,
} from "@dockosha/extension-api";
import { NextResponse } from "next/server";
import { restApiEnabled } from "@/lib/featureSwitches";
import { processLogger } from "@/server/processLogger";
import {
  buildExtensionAuditLabels,
  type ExtensionAuditLabels,
} from "./auditLabels";
import { matchExtensionPath } from "./paths";
import { getServerExtensionRegistry } from "./registry";
import {
  createExtensionBackgroundHost,
  createExtensionRequestHost,
  extensionViewerMessagesFor,
  renderExtensionEmailById,
} from "./serverHost";

/**
 * The app's server side of the add-on seam. Every function works without an
 * add-on: lookups find nothing, hooks do nothing, routes answer 404.
 */

/** A hook that takes longer is logged and left behind. */
export const EXTENSION_HOOK_TIMEOUT_MS = 5_000;

/**
 * A billing event handler that takes longer fails, so the webhook answers
 * 500 and the payment provider sends the event again.
 */
export const EXTENSION_BILLING_HANDLER_TIMEOUT_MS = 15_000;

const hasOwn = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

/** The linked add-on's server manifest, or null when none is usable. */
export const getServerExtension = (): ServerExtensionManifest | null =>
  getServerExtensionRegistry()?.manifest ?? null;

/** Feature keys the linked add-on implements; empty without one. */
export const installedExtensionFeatures = (): readonly string[] =>
  getServerExtension()?.features ?? [];

export const isExtensionFeatureInstalled = (feature: string): boolean =>
  installedExtensionFeatures().includes(feature);

/** The add-on's viewer text in one language; empty without an add-on. */
export const getExtensionViewerMessages = (
  language: ExtensionViewerLanguage,
): Readonly<Record<string, string>> => extensionViewerMessagesFor(language);

/** Names of the add-on's own audit entries; empty without an add-on. */
export const getExtensionAuditLabels = (): ExtensionAuditLabels =>
  buildExtensionAuditLabels(getServerExtension()?.auditActions);

/** The add-on's email with this id, if any. */
export const getExtensionEmail = (id: string): ExtensionEmail | undefined => {
  const emails = getServerExtension()?.emails;
  return emails && hasOwn(emails, id) ? emails[id] : undefined;
};

/** Renders the add-on's email with this id; null when there is none. */
export const renderExtensionEmail = (
  id: string,
  data: unknown,
): Promise<ExtensionEmailContent | null> => renderExtensionEmailById(id, data);

/**
 * The add-on's handler for a job type. The job runner looks up its own
 * types first, so an add-on can never replace a Core job.
 */
export const getExtensionJobHandler = (
  type: string,
): ExtensionJobHandler | undefined => {
  const handlers = getServerExtension()?.jobHandlers;
  return handlers && hasOwn(handlers, type) ? handlers[type] : undefined;
};

/** The host the job runner passes to an add-on job; null without an add-on. */
export const getExtensionBackgroundHost =
  (): ExtensionBackgroundHost | null => {
    const manifest = getServerExtension();
    return manifest ? createExtensionBackgroundHost(manifest.id) : null;
  };

/**
 * Runs the add-on's handler for a hook point and says whether it succeeded,
 * for a hook that is repeated until it does (`workspace.deleted`). True as
 * well when there is no add-on or no handler: nothing is left to repeat.
 * Never throws and never takes longer than EXTENSION_HOOK_TIMEOUT_MS.
 */
export const deliverExtensionHook = async <Point extends ExtensionHookPoint>(
  point: Point,
  payload: ExtensionHookPayloads[Point],
): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let addonId: string | undefined;
  try {
    const manifest = getServerExtension();
    const handler = manifest?.serverHooks?.[point];
    if (!manifest || !handler) return true;
    addonId = manifest.id;
    const host = createExtensionBackgroundHost(manifest.id);
    await Promise.race([
      Promise.resolve().then(() => handler(payload, { host })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the hook timed out")),
          EXTENSION_HOOK_TIMEOUT_MS,
        );
      }),
    ]);
    return true;
  } catch (error) {
    processLogger.error(`[extensions] hook ${point} failed`, {
      addon: addonId,
      error,
    });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Runs the add-on's handler for a hook point once. Never throws and never
 * takes longer than EXTENSION_HOOK_TIMEOUT_MS: a failing hook is logged and
 * Core carries on.
 */
export const runExtensionHook = async <Point extends ExtensionHookPoint>(
  point: Point,
  payload: ExtensionHookPayloads[Point],
): Promise<void> => {
  await deliverExtensionHook(point, payload);
};

/**
 * Runs the add-on's handler for a verified billing event. Call it after
 * Core's own work for the event. Returns false when the add-on has no
 * handler for the type. Throws when the handler throws or takes longer than
 * EXTENSION_BILLING_HANDLER_TIMEOUT_MS: the webhook must then answer 500 so
 * the provider sends the event again.
 */
export const runExtensionBillingEventHandler = async (
  event: ExtensionBillingEvent,
): Promise<boolean> => {
  const manifest = getServerExtension();
  const handlers = manifest?.billingEventHandlers;
  if (!manifest || !handlers || !hasOwn(handlers, event.type)) return false;
  const handler = handlers[event.type];
  const host = createExtensionBackgroundHost(manifest.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => handler(event, { host })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the billing event handler timed out")),
          EXTENSION_BILLING_HANDLER_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    processLogger.error(
      `[extensions] billing event handler ${event.type} failed`,
      { addon: manifest.id, eventId: event.id, error },
    );
    throw new Error(`The add-on could not handle billing event ${event.id}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return true;
};

export type ExtensionRouteMatch = {
  route: ExtensionRoute;
  params: Readonly<Record<string, string>>;
};

/**
 * The add-on route for a method and the segments after /api/x/ (or, with
 * `prefix: "v1"`, after /api/v1/). A route is found under its own prefix only.
 */
export const resolveExtensionRoute = (
  method: string,
  pathSegments: readonly string[],
  prefix: ExtensionRoutePrefix = "x",
): ExtensionRouteMatch | null => {
  const registry = getServerExtensionRegistry();
  if (!registry) return null;
  const wanted = method.toUpperCase();
  for (const { route, path, prefix: routePrefix } of registry.routes) {
    if (routePrefix !== prefix || route.method !== wanted) continue;
    const params = matchExtensionPath(path, pathSegments);
    if (params) return { route, params };
  }
  return null;
};

/** Methods that some add-on route under `prefix` accepts for these segments. */
export const allowedExtensionRouteMethods = (
  pathSegments: readonly string[],
  prefix: ExtensionRoutePrefix = "x",
): ExtensionHttpMethod[] => {
  const registry = getServerExtensionRegistry();
  if (!registry) return [];
  const methods = new Set<ExtensionHttpMethod>();
  for (const { route, path, prefix: routePrefix } of registry.routes) {
    if (routePrefix !== prefix) continue;
    if (matchExtensionPath(path, pathSegments)) methods.add(route.method);
  }
  return [...methods];
};

/** The REST API version that /api/v1 answers carry. */
export const EXTENSION_API_V1_VERSION_HEADER = "X-DocKosha-Api-Version";

// Errors /api/v1 answers itself (no route, a failing route), in the API's
// error shape: { error: { code, message, request_id } }.
const apiV1Error = (
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response => {
  const requestId = crypto.randomUUID();
  return NextResponse.json(
    { error: { code, message, request_id: requestId } },
    {
      status,
      headers: {
        ...headers,
        "X-Request-Id": requestId,
        [EXTENSION_API_V1_VERSION_HEADER]: "1",
      },
    },
  );
};

const routeNotFound = (prefix: ExtensionRoutePrefix): Response =>
  prefix === "v1"
    ? apiV1Error(404, "NOT_FOUND", "Not found")
    : NextResponse.json({ error: "Not found" }, { status: 404 });

const routeMethodNotAllowed = (
  prefix: ExtensionRoutePrefix,
  allow: readonly ExtensionHttpMethod[],
): Response => {
  const headers = { Allow: allow.join(", ") };
  return prefix === "v1"
    ? apiV1Error(405, "METHOD_NOT_ALLOWED", "Method not allowed", headers)
    : NextResponse.json(
        { error: "Method not allowed" },
        { status: 405, headers },
      );
};

const routeServerError = (prefix: ExtensionRoutePrefix): Response =>
  prefix === "v1"
    ? apiV1Error(500, "SERVER_ERROR", "Server error")
    : NextResponse.json({ error: "Server error" }, { status: 500 });

/**
 * Answers a request to /api/x/<segments> (or /api/v1/<segments> with
 * `prefix: "v1"`). 404 when no route matches, including without an add-on.
 */
export const handleExtensionRouteRequest = async (
  request: Request,
  pathSegments: readonly string[],
  prefix: ExtensionRoutePrefix = "x",
): Promise<Response> => {
  const match = resolveExtensionRoute(request.method, pathSegments, prefix);
  if (!match) {
    const allow = allowedExtensionRouteMethods(pathSegments, prefix);
    if (allow.length > 0) return routeMethodNotAllowed(prefix, allow);
    return routeNotFound(prefix);
  }
  const manifest = getServerExtension();
  const addonId = manifest?.id ?? "unknown";
  try {
    const response = await match.route.handler(request, {
      params: match.params,
      path: [...pathSegments],
      prefix,
      host: createExtensionRequestHost(addonId),
    });
    if (!(response instanceof Response)) {
      throw new Error("the route handler did not return a Response");
    }
    return response;
  } catch (error) {
    processLogger.error(
      `[extensions] route ${prefix === "v1" ? "v1 " : ""}${match.route.method} ${match.route.path} failed`,
      { addon: addonId, error },
    );
    return routeServerError(prefix);
  }
};

/** The paid feature that `/api/v1` serves. */
export const EXTENSION_API_V1_FEATURE = "rest_api";

/**
 * Whether this build serves `/api/v1` at all: the linked add-on implements
 * the REST API (its manifest lists `rest_api`) and the `REST_API` switch is
 * on. Each workspace's own access (plan, key) is the add-on's to check on
 * every request, through `features.access`.
 */
export const isExtensionApiV1Served = (): boolean => {
  try {
    return (
      isExtensionFeatureInstalled(EXTENSION_API_V1_FEATURE) && restApiEnabled()
    );
  } catch (error) {
    processLogger.error("[extensions] /api/v1 availability check failed", {
      error,
    });
    return false;
  }
};

/**
 * Answers a request to /api/v1/<segments>: the add-on's `v1` routes. 404
 * for every path and method when the API is not served (no add-on, an
 * add-on without the REST API, or `REST_API=off`). `OPTIONS` answers 204
 * with the methods the path accepts, or 404 when it accepts none.
 */
export const handleExtensionApiV1Request = async (
  request: Request,
  pathSegments: readonly string[],
): Promise<Response> => {
  if (!isExtensionApiV1Served()) return routeNotFound("v1");
  if (request.method.toUpperCase() === "OPTIONS") {
    const allow = allowedExtensionRouteMethods(pathSegments, "v1");
    if (allow.length === 0) return routeNotFound("v1");
    return new Response(null, {
      status: 204,
      headers: {
        Allow: [...allow, "OPTIONS"].join(", "),
        "X-Request-Id": crypto.randomUUID(),
        [EXTENSION_API_V1_VERSION_HEADER]: "1",
      },
    });
  }
  return handleExtensionRouteRequest(request, pathSegments, "v1");
};

// The documents are the same for everybody and hold nothing private, so any
// website may read them. No cookie goes along with "*".
const WELL_KNOWN_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
} as const;
const WELL_KNOWN_METHODS = "GET, HEAD, OPTIONS";

/**
 * Answers a request to /.well-known/<segments>: the add-on's `wellKnown`
 * handler for exactly this path, and 404 for any other path or without an
 * add-on. The handler gets the background host, without session members.
 */
export const handleExtensionWellKnownRequest = async (
  request: Request,
  pathSegments: readonly string[],
): Promise<Response> => {
  const manifest = getServerExtension();
  const handlers = manifest?.wellKnown;
  const path = pathSegments.join("/");
  if (!manifest || !handlers || !hasOwn(handlers, path)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (request.method.toUpperCase() === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...WELL_KNOWN_CORS_HEADERS,
        Allow: WELL_KNOWN_METHODS,
        "Access-Control-Allow-Methods": WELL_KNOWN_METHODS,
        "Access-Control-Allow-Headers": "*",
      },
    });
  }
  try {
    const response = await handlers[path](request, {
      path: [...pathSegments],
      host: createExtensionBackgroundHost(manifest.id),
    });
    if (!(response instanceof Response)) {
      throw new Error("the handler did not return a Response");
    }
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(WELL_KNOWN_CORS_HEADERS)) {
      headers.set(name, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    processLogger.error(`[extensions] /.well-known/${path} failed`, {
      addon: manifest.id,
      error,
    });
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
};

export type ExtensionScreenMatch = {
  screen: ExtensionScreenDeclaration;
  params: Readonly<Record<string, string>>;
};

/** The add-on screen for the segments after /x/, or null. */
export const resolveExtensionScreen = (
  pathSegments: readonly string[],
): ExtensionScreenMatch | null => {
  const registry = getServerExtensionRegistry();
  if (!registry) return null;
  for (const { screen, path } of registry.screens) {
    const params = matchExtensionPath(path, pathSegments);
    if (params) return { screen, params };
  }
  return null;
};
