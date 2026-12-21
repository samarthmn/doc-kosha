import {
  EXTENSION_API_VERSION,
  type ClientExtensionManifest,
  type ExtensionHookPoint,
  type ExtensionHttpMethod,
  type ExtensionSlotId,
  type ExtensionViewerLanguage,
  type ServerExtensionManifest,
} from "@dockosha/extension-api";
import type { PublicLanguage } from "@/modules/public-links/types";
import { compileExtensionPath } from "./paths";

/**
 * Checks an add-on manifest before the app uses any of it. An invalid
 * manifest makes the app behave as if no add-on were linked, so a broken or
 * incompatible add-on can never half-load.
 */

type ValidationResult<Manifest> =
  { ok: true; manifest: Manifest } | { ok: false; reason: string };

// The add-on's viewer languages must be exactly the viewer's languages.
type SameKeys<A extends string, B extends string> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;
const _viewerLanguagesMatch: SameKeys<ExtensionViewerLanguage, PublicLanguage> =
  true;

// Records keyed by each union, so a new member fails typecheck until listed.
const VIEWER_LANGUAGES: Record<ExtensionViewerLanguage, true> = {
  en: true,
  fr: true,
  es: true,
  de: true,
};
const EXTENSION_HOOK_POINTS: Record<ExtensionHookPoint, true> = {
  "dataRoom.created": true,
  "document.uploadFinished": true,
  "job.dead": true,
};
const EXTENSION_SLOT_IDS: Record<ExtensionSlotId, true> = {
  "audit-log.actions": true,
};
const EXTENSION_HTTP_METHODS: Record<ExtensionHttpMethod, true> = {
  GET: true,
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};

const ADDON_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFunction = (value: unknown): boolean => typeof value === "function";

// Function components, classes, and memo/forwardRef/lazy objects.
const isComponent = (value: unknown): boolean =>
  typeof value === "function" || (isRecord(value) && "$$typeof" in value);

const hasKey = <T extends string>(
  record: Record<T, true>,
  key: string,
): key is T => Object.prototype.hasOwnProperty.call(record, key);

const checkBase = (value: Record<string, unknown>): string | null => {
  if (typeof value.id !== "string" || !ADDON_ID.test(value.id)) {
    return "id must be lower-case letters, digits and -";
  }
  if (value.apiVersion !== EXTENSION_API_VERSION) {
    return `apiVersion is ${JSON.stringify(value.apiVersion)}, but this app needs ${EXTENSION_API_VERSION}`;
  }
  if (typeof value.revision !== "string" || value.revision.trim() === "") {
    return "revision must be a non-empty string";
  }
  if (
    !Array.isArray(value.features) ||
    value.features.some(
      (feature) => typeof feature !== "string" || feature === "",
    )
  ) {
    return "features must be a list of feature keys";
  }
  if (value.viewerMessages !== undefined) {
    if (!isRecord(value.viewerMessages)) {
      return "viewerMessages must be an object";
    }
    for (const language of Object.keys(VIEWER_LANGUAGES)) {
      const messages = value.viewerMessages[language];
      if (!isRecord(messages)) {
        return `viewerMessages.${language} is missing`;
      }
      for (const [key, text] of Object.entries(messages)) {
        if (typeof text !== "string") {
          return `viewerMessages.${language}.${key} must be text`;
        }
      }
    }
    for (const language of Object.keys(value.viewerMessages)) {
      if (!hasKey(VIEWER_LANGUAGES, language)) {
        return `viewerMessages.${language} is not a viewer language`;
      }
    }
  }
  return null;
};

const checkScreenDeclarations = (screens: unknown): string | null => {
  if (screens === undefined) return null;
  if (!Array.isArray(screens)) return "screens must be a list";
  const ids = new Set<string>();
  for (const [index, screen] of screens.entries()) {
    if (!isRecord(screen)) return `screens[${index}] must be an object`;
    if (typeof screen.id !== "string" || !ENTRY_ID.test(screen.id)) {
      return `screens[${index}].id is not valid`;
    }
    if (ids.has(screen.id)) return `screens[${index}].id is repeated`;
    ids.add(screen.id);
    if (
      typeof screen.path !== "string" ||
      compileExtensionPath(screen.path) === null
    ) {
      return `screens[${index}].path is not a valid path`;
    }
    if (typeof screen.title !== "string" || screen.title.trim() === "") {
      return `screens[${index}].title is missing`;
    }
  }
  return null;
};

const checkRoutes = (routes: unknown): string | null => {
  if (routes === undefined) return null;
  if (!Array.isArray(routes)) return "routes must be a list";
  for (const [index, route] of routes.entries()) {
    if (!isRecord(route)) return `routes[${index}] must be an object`;
    if (
      typeof route.method !== "string" ||
      !hasKey(EXTENSION_HTTP_METHODS, route.method)
    ) {
      return `routes[${index}].method is not supported`;
    }
    if (
      typeof route.path !== "string" ||
      compileExtensionPath(route.path) === null
    ) {
      return `routes[${index}].path is not a valid path`;
    }
    if (!isFunction(route.handler)) {
      return `routes[${index}].handler must be a function`;
    }
  }
  return null;
};

const checkNamedEntries = (
  label: string,
  entries: unknown,
  method: string,
): string | null => {
  if (entries === undefined) return null;
  if (!isRecord(entries)) return `${label} must be an object`;
  for (const [name, entry] of Object.entries(entries)) {
    if (!ENTRY_ID.test(name)) return `${label}.${name} has an invalid name`;
    if (!isRecord(entry) || !isFunction(entry[method])) {
      return `${label}.${name}.${method} must be a function`;
    }
  }
  return null;
};

const checkServerHooks = (hooks: unknown): string | null => {
  if (hooks === undefined) return null;
  if (!isRecord(hooks)) return "serverHooks must be an object";
  for (const [point, handler] of Object.entries(hooks)) {
    if (!hasKey(EXTENSION_HOOK_POINTS, point)) {
      return `serverHooks.${point} is not a hook point`;
    }
    if (!isFunction(handler)) {
      return `serverHooks.${point} must be a function`;
    }
  }
  return null;
};

const checkClientScreens = (screens: unknown): string | null => {
  if (screens === undefined) return null;
  if (!Array.isArray(screens)) return "screens must be a list";
  for (const [index, screen] of screens.entries()) {
    if (!isRecord(screen)) return `screens[${index}] must be an object`;
    if (typeof screen.id !== "string" || !ENTRY_ID.test(screen.id)) {
      return `screens[${index}].id is not valid`;
    }
    if (!isComponent(screen.component)) {
      return `screens[${index}].component must be a component`;
    }
  }
  return null;
};

const checkSlots = (slots: unknown): string | null => {
  if (slots === undefined) return null;
  if (!isRecord(slots)) return "slots must be an object";
  for (const [id, entry] of Object.entries(slots)) {
    if (!hasKey(EXTENSION_SLOT_IDS, id)) return `slots.${id} is not a slot`;
    if (!isRecord(entry) || !isComponent(entry.component)) {
      return `slots.${id}.component must be a component`;
    }
    if (
      entry.feature !== undefined &&
      (typeof entry.feature !== "string" || entry.feature === "")
    ) {
      return `slots.${id}.feature must be a feature key`;
    }
  }
  return null;
};

const firstProblem = (checks: Array<() => string | null>): string | null => {
  for (const check of checks) {
    const problem = check();
    if (problem) return problem;
  }
  return null;
};

export const validateServerManifest = (
  value: unknown,
): ValidationResult<ServerExtensionManifest> => {
  if (!isRecord(value))
    return { ok: false, reason: "manifest is not an object" };
  const problem = firstProblem([
    () => checkBase(value),
    () => checkRoutes(value.routes),
    () => checkScreenDeclarations(value.screens),
    () => checkServerHooks(value.serverHooks),
    () => checkNamedEntries("jobHandlers", value.jobHandlers, "runStep"),
    () => checkNamedEntries("emails", value.emails, "render"),
  ]);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, manifest: value as ServerExtensionManifest };
};

export const validateClientManifest = (
  value: unknown,
): ValidationResult<ClientExtensionManifest> => {
  if (!isRecord(value))
    return { ok: false, reason: "manifest is not an object" };
  const problem = firstProblem([
    () => checkBase(value),
    () => checkClientScreens(value.screens),
    () => checkSlots(value.slots),
  ]);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, manifest: value as ClientExtensionManifest };
};

/** Reads `manifest` from an entry module, whatever the module's type. */
export const readManifestExport = (entry: unknown): unknown =>
  typeof entry === "object" && entry !== null
    ? (entry as { manifest?: unknown }).manifest
    : undefined;
