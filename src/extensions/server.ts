import "server-only";

import type {
  ExtensionBackgroundHost,
  ExtensionEmail,
  ExtensionEmailContent,
  ExtensionHookPayloads,
  ExtensionHookPoint,
  ExtensionHttpMethod,
  ExtensionJobHandler,
  ExtensionRoute,
  ExtensionScreenDeclaration,
  ExtensionViewerLanguage,
  ServerExtensionManifest,
} from "@dockosha/extension-api";
import { NextResponse } from "next/server";
import { processLogger } from "@/server/processLogger";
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
 * Runs the add-on's handler for a hook point. Never throws and never takes
 * longer than EXTENSION_HOOK_TIMEOUT_MS: a failing hook is logged and Core
 * carries on.
 */
export const runExtensionHook = async <Point extends ExtensionHookPoint>(
  point: Point,
  payload: ExtensionHookPayloads[Point],
): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let addonId: string | undefined;
  try {
    const manifest = getServerExtension();
    const handler = manifest?.serverHooks?.[point];
    if (!manifest || !handler) return;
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
  } catch (error) {
    processLogger.error(`[extensions] hook ${point} failed`, {
      addon: addonId,
      error,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export type ExtensionRouteMatch = {
  route: ExtensionRoute;
  params: Readonly<Record<string, string>>;
};

/** The add-on route for a method and the segments after /api/x/. */
export const resolveExtensionRoute = (
  method: string,
  pathSegments: readonly string[],
): ExtensionRouteMatch | null => {
  const registry = getServerExtensionRegistry();
  if (!registry) return null;
  const wanted = method.toUpperCase();
  for (const { route, path } of registry.routes) {
    if (route.method !== wanted) continue;
    const params = matchExtensionPath(path, pathSegments);
    if (params) return { route, params };
  }
  return null;
};

/** Methods that some add-on route accepts for these segments. */
export const allowedExtensionRouteMethods = (
  pathSegments: readonly string[],
): ExtensionHttpMethod[] => {
  const registry = getServerExtensionRegistry();
  if (!registry) return [];
  const methods = new Set<ExtensionHttpMethod>();
  for (const { route, path } of registry.routes) {
    if (matchExtensionPath(path, pathSegments)) methods.add(route.method);
  }
  return [...methods];
};

/** Answers a request to /api/x/<segments>. 404 when no route matches. */
export const handleExtensionRouteRequest = async (
  request: Request,
  pathSegments: readonly string[],
): Promise<Response> => {
  const match = resolveExtensionRoute(request.method, pathSegments);
  if (!match) {
    const allow = allowedExtensionRouteMethods(pathSegments);
    if (allow.length > 0) {
      return NextResponse.json(
        { error: "Method not allowed" },
        { status: 405, headers: { Allow: allow.join(", ") } },
      );
    }
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const manifest = getServerExtension();
  const addonId = manifest?.id ?? "unknown";
  try {
    const response = await match.route.handler(request, {
      params: match.params,
      path: [...pathSegments],
      host: createExtensionRequestHost(addonId),
    });
    if (!(response instanceof Response)) {
      throw new Error("the route handler did not return a Response");
    }
    return response;
  } catch (error) {
    processLogger.error(
      `[extensions] route ${match.route.method} ${match.route.path} failed`,
      { addon: addonId, error },
    );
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
