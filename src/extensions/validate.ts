import {
  EXTENSION_API_VERSION,
  type ClientExtensionManifest,
  type ExtensionHookPoint,
  type ExtensionHttpMethod,
  type ExtensionRoutePrefix,
  type ExtensionSlotId,
  type ExtensionViewerLanguage,
  type ServerExtensionManifest,
} from "@dockosha/extension-api";
import type { PublicLanguage } from "@/modules/public-links/types";
import { compileExtensionPath } from "./paths";

/**
 * Checks an add-on manifest before the app uses any of it. A manifest for
 * another API version, or a malformed version-1 point, makes the app behave
 * as if no add-on were linked, so a broken or incompatible add-on can never
 * half-load.
 *
 * The points version 2 added (routes under `v1`, the new slots and hooks,
 * the lists of slot entries, `onCancelled` and `canAccess` on job handlers,
 * and `billingEventHandlers`), version 3 added (two slots, a hook,
 * `wellKnown` and `auditActions`) and version 4 added (three slots and the
 * panel) are checked entry by entry: a malformed
 * entry is dropped and named in `warnings`, and the rest of the add-on loads.
 * Dropping an entry only ever removes something; it never grants anything.
 */

type ValidationResult<Manifest> =
  | { ok: true; manifest: Manifest; warnings: readonly string[] }
  | { ok: false; reason: string };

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
// The version that added the point. `1`: a malformed one refuses the manifest.
// Later versions: a malformed entry is dropped.
const EXTENSION_HOOK_POINTS: Record<ExtensionHookPoint, 1 | 2 | 3> = {
  "dataRoom.created": 1,
  "document.uploadFinished": 1,
  "job.dead": 1,
  "document.replaced": 2,
  "document.deleted": 2,
  "document.redacted": 2,
  "access.changed": 2,
  "link.disabled": 2,
  "job.cancelled": 2,
  "subscription.changed": 2,
  "workspace.deleted": 3,
};
const EXTENSION_SLOT_IDS: Record<ExtensionSlotId, 1 | 2 | 3 | 4> = {
  "audit-log.actions": 1,
  "settings.tabs": 2,
  "data-room.actions": 2,
  "document.actions": 2,
  "data-rooms.actions": 3,
  "documents.list-actions": 3,
  "data-rooms.row-actions": 4,
  "documents.row-actions": 4,
  "document.redaction-actions": 4,
};
const EXTENSION_ROUTE_PREFIXES: Record<ExtensionRoutePrefix, true> = {
  x: true,
  v1: true,
};
// Slots whose every entry needs an id and a label.
const LABELLED_SLOTS: ReadonlySet<ExtensionSlotId> = new Set<ExtensionSlotId>([
  "settings.tabs",
]);
const EXTENSION_HTTP_METHODS: Record<ExtensionHttpMethod, true> = {
  GET: true,
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};

const ADDON_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
// A payment provider event type, for example `checkout.session.completed`.
const BILLING_EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,5}$/u;
const SLOT_LABEL_MAX_LENGTH = 80;
const MAX_TAB_ALIASES = 20;
// An audit entry's event and resource type (as `audit.record` accepts them).
const AUDIT_NAME = /^[a-z][a-z0-9_]{0,99}$/u;
const AUDIT_LABEL_MAX_LENGTH = 80;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFunction = (value: unknown): boolean => typeof value === "function";

// Function components, classes, and memo/forwardRef/lazy objects.
const isComponent = (value: unknown): boolean =>
  typeof value === "function" || (isRecord(value) && "$$typeof" in value);

const hasKey = <T extends string>(
  record: Record<T, unknown>,
  key: string,
): key is T => Object.prototype.hasOwnProperty.call(record, key);

/** A later version's point after its malformed entries were dropped. */
type Sanitized<T> = { value: T; warnings: string[] };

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

const routeProblem = (route: Record<string, unknown>): string | null => {
  if (
    typeof route.method !== "string" ||
    !hasKey(EXTENSION_HTTP_METHODS, route.method)
  ) {
    return "method is not supported";
  }
  if (
    typeof route.path !== "string" ||
    compileExtensionPath(route.path) === null
  ) {
    return "path is not a valid path";
  }
  if (!isFunction(route.handler)) return "handler must be a function";
  return null;
};

const isVersion2Route = (route: unknown): boolean =>
  isRecord(route) && route.prefix !== undefined && route.prefix !== "x";

/** Version-1 routes (/api/x): one malformed route refuses the manifest. */
const checkRoutes = (routes: unknown): string | null => {
  if (routes === undefined) return null;
  if (!Array.isArray(routes)) return "routes must be a list";
  for (const [index, route] of routes.entries()) {
    if (isVersion2Route(route)) continue;
    if (!isRecord(route)) return `routes[${index}] must be an object`;
    const problem = routeProblem(route);
    if (problem) return `routes[${index}].${problem}`;
  }
  return null;
};

/** Version-2 routes (a prefix other than `x`): malformed ones are dropped. */
const sanitizeRoutes = (routes: unknown): Sanitized<unknown> => {
  if (!Array.isArray(routes)) return { value: routes, warnings: [] };
  const warnings: string[] = [];
  const kept = routes.filter((route, index) => {
    if (!isVersion2Route(route)) return true;
    const record = route as Record<string, unknown>;
    if (
      typeof record.prefix !== "string" ||
      !hasKey(EXTENSION_ROUTE_PREFIXES, record.prefix)
    ) {
      warnings.push(`routes[${index}].prefix is not a route prefix`);
      return false;
    }
    const problem = routeProblem(record);
    if (problem) {
      warnings.push(`routes[${index}].${problem}`);
      return false;
    }
    return true;
  });
  return { value: kept, warnings };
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

/** Unknown points and malformed version-1 hooks refuse the manifest. */
const checkServerHooks = (hooks: unknown): string | null => {
  if (hooks === undefined) return null;
  if (!isRecord(hooks)) return "serverHooks must be an object";
  for (const [point, handler] of Object.entries(hooks)) {
    if (!hasKey(EXTENSION_HOOK_POINTS, point)) {
      return `serverHooks.${point} is not a hook point`;
    }
    if (EXTENSION_HOOK_POINTS[point] === 1 && !isFunction(handler)) {
      return `serverHooks.${point} must be a function`;
    }
  }
  return null;
};

/** Malformed hooks of later versions are dropped. */
const sanitizeServerHooks = (hooks: unknown): Sanitized<unknown> => {
  if (!isRecord(hooks)) return { value: hooks, warnings: [] };
  const warnings: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const [point, handler] of Object.entries(hooks)) {
    if (!isFunction(handler)) {
      warnings.push(`serverHooks.${point} must be a function`);
      continue;
    }
    kept[point] = handler;
  }
  return { value: kept, warnings };
};

/** A job handler whose version-2 members are malformed is dropped. */
const sanitizeJobHandlers = (handlers: unknown): Sanitized<unknown> => {
  if (!isRecord(handlers)) return { value: handlers, warnings: [] };
  const warnings: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const [name, handler] of Object.entries(handlers)) {
    const record = handler as Record<string, unknown>;
    const bad = (["onCancelled", "canAccess"] as const).find(
      (member) => record[member] !== undefined && !isFunction(record[member]),
    );
    if (bad) {
      warnings.push(`jobHandlers.${name}.${bad} must be a function`);
      continue;
    }
    kept[name] = handler;
  }
  return { value: kept, warnings };
};

/** Malformed billing event handlers are dropped. */
const sanitizeBillingEventHandlers = (
  handlers: unknown,
): Sanitized<unknown> => {
  if (handlers === undefined) return { value: undefined, warnings: [] };
  if (!isRecord(handlers)) {
    return {
      value: undefined,
      warnings: ["billingEventHandlers must be an object"],
    };
  }
  const warnings: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const [eventType, handler] of Object.entries(handlers)) {
    if (!BILLING_EVENT_TYPE.test(eventType)) {
      warnings.push(`billingEventHandlers.${eventType} is not an event type`);
      continue;
    }
    if (!isFunction(handler)) {
      warnings.push(`billingEventHandlers.${eventType} must be a function`);
      continue;
    }
    kept[eventType] = handler;
  }
  return { value: kept, warnings };
};

/** Malformed `/.well-known/` handlers are dropped. */
const sanitizeWellKnown = (handlers: unknown): Sanitized<unknown> => {
  if (handlers === undefined) return { value: undefined, warnings: [] };
  if (!isRecord(handlers)) {
    return { value: undefined, warnings: ["wellKnown must be an object"] };
  }
  const warnings: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const [path, handler] of Object.entries(handlers)) {
    const compiled = compileExtensionPath(path);
    if (!compiled || compiled.some((segment) => segment.kind !== "literal")) {
      warnings.push(`wellKnown.${path} is not a literal path`);
      continue;
    }
    if (!isFunction(handler)) {
      warnings.push(`wellKnown.${path} must be a function`);
      continue;
    }
    kept[path] = handler;
  }
  return { value: kept, warnings };
};

const isAuditLabel = (value: unknown): boolean =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value.length <= AUDIT_LABEL_MAX_LENGTH;

/** Malformed audit names, and a second name for an event type, are dropped. */
const sanitizeAuditActions = (actions: unknown): Sanitized<unknown> => {
  if (actions === undefined) return { value: undefined, warnings: [] };
  if (!Array.isArray(actions)) {
    return { value: undefined, warnings: ["auditActions must be a list"] };
  }
  const warnings: string[] = [];
  const eventTypes = new Set<string>();
  const kept = actions.filter((action, index) => {
    const problem = ((): string | null => {
      if (!isRecord(action)) return "must be an object";
      const { eventType, resourceType } = action;
      if (typeof eventType !== "string" || !AUDIT_NAME.test(eventType)) {
        return "eventType is not valid";
      }
      if (typeof resourceType !== "string" || !AUDIT_NAME.test(resourceType)) {
        return "resourceType is not valid";
      }
      if (!isAuditLabel(action.label) || !isAuditLabel(action.resourceLabel)) {
        return `labels must be 1 to ${AUDIT_LABEL_MAX_LENGTH} characters`;
      }
      if (eventTypes.has(eventType)) return "eventType is repeated";
      eventTypes.add(eventType);
      return null;
    })();
    if (problem) warnings.push(`auditActions[${index}] ${problem}`);
    return problem === null;
  });
  return { value: kept, warnings };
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

const isOptionalFeatureKey = (value: unknown): boolean =>
  value === undefined || (typeof value === "string" && value !== "");

const isLabel = (value: unknown): boolean =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value.length <= SLOT_LABEL_MAX_LENGTH;

const slotEntryProblem = (
  id: ExtensionSlotId,
  entry: unknown,
): string | null => {
  if (!isRecord(entry) || !isComponent(entry.component)) {
    return "component must be a component";
  }
  if (
    entry.feature !== undefined &&
    (typeof entry.feature !== "string" || entry.feature === "")
  ) {
    return "feature must be a feature key";
  }
  if (
    entry.id !== undefined &&
    (typeof entry.id !== "string" || !ENTRY_ID.test(entry.id))
  ) {
    return "id is not valid";
  }
  if (entry.label !== undefined && !isLabel(entry.label)) {
    return `label must be 1 to ${SLOT_LABEL_MAX_LENGTH} characters`;
  }
  for (const member of ["hiddenUntilEnabled", "hiddenUntilAllowed"] as const) {
    if (!isOptionalFeatureKey(entry[member])) {
      return `${member} must be a feature key`;
    }
  }
  if (entry.icon !== undefined && !isComponent(entry.icon)) {
    return "icon must be a component";
  }
  if (
    entry.aliases !== undefined &&
    (!Array.isArray(entry.aliases) ||
      entry.aliases.length > MAX_TAB_ALIASES ||
      entry.aliases.some(
        (alias) => typeof alias !== "string" || !ENTRY_ID.test(alias),
      ))
  ) {
    return "aliases must be a list of ids";
  }
  if (LABELLED_SLOTS.has(id) && (entry.id === undefined || !entry.label)) {
    return "needs an id and a label";
  }
  return null;
};

// The version-1 form: one entry in a version-1 slot.
const isVersion1SlotEntry = (id: ExtensionSlotId, entry: unknown): boolean =>
  EXTENSION_SLOT_IDS[id] === 1 && !Array.isArray(entry);

/**
 * Unknown slot ids and a malformed single entry in a version-1 slot refuse
 * the manifest.
 */
const checkSlots = (slots: unknown): string | null => {
  if (slots === undefined) return null;
  if (!isRecord(slots)) return "slots must be an object";
  for (const [id, entry] of Object.entries(slots)) {
    if (!hasKey(EXTENSION_SLOT_IDS, id)) return `slots.${id} is not a slot`;
    if (!isVersion1SlotEntry(id, entry)) continue;
    const problem = slotEntryProblem(id, entry);
    if (problem) return `slots.${id}.${problem}`;
  }
  return null;
};

/**
 * Later slots and lists: malformed entries, and entries whose id
 * repeats an earlier one, are dropped.
 */
const sanitizeSlots = (slots: unknown): Sanitized<unknown> => {
  if (!isRecord(slots)) return { value: slots, warnings: [] };
  const warnings: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(slots)) {
    if (!hasKey(EXTENSION_SLOT_IDS, id) || isVersion1SlotEntry(id, value)) {
      kept[id] = value;
      continue;
    }
    if (!Array.isArray(value)) {
      const problem = slotEntryProblem(id, value);
      if (problem) warnings.push(`slots.${id}.${problem}`);
      else kept[id] = value;
      continue;
    }
    const ids = new Set<string>();
    const entries = value.filter((entry, index) => {
      const problem =
        slotEntryProblem(id, entry) ??
        (isRecord(entry) && typeof entry.id === "string" && ids.has(entry.id)
          ? "id is repeated"
          : null);
      if (problem) {
        warnings.push(`slots.${id}[${index}].${problem}`);
        return false;
      }
      if (isRecord(entry) && typeof entry.id === "string") ids.add(entry.id);
      return true;
    });
    if (entries.length > 0) kept[id] = entries;
  }
  return { value: kept, warnings };
};

/** A malformed panel is dropped. */
const sanitizePanel = (panel: unknown): Sanitized<unknown> => {
  if (panel === undefined) return { value: undefined, warnings: [] };
  const problem = ((): string | null => {
    if (!isRecord(panel) || !isComponent(panel.component)) {
      return "component must be a component";
    }
    if (typeof panel.id !== "string" || !ENTRY_ID.test(panel.id)) {
      return "id is not valid";
    }
    if (!isLabel(panel.label)) {
      return `label must be 1 to ${SLOT_LABEL_MAX_LENGTH} characters`;
    }
    if (panel.icon !== undefined && !isComponent(panel.icon)) {
      return "icon must be a component";
    }
    return isOptionalFeatureKey(panel.hiddenUntilEnabled)
      ? null
      : "hiddenUntilEnabled must be a feature key";
  })();
  return problem
    ? { value: undefined, warnings: [`panel.${problem}`] }
    : { value: panel, warnings: [] };
};

/** A copy of the manifest with these fields replaced; undefined ones left out. */
const withFields = (
  value: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...value };
  for (const [key, field] of Object.entries(fields)) {
    if (field === undefined) delete copy[key];
    else copy[key] = field;
  }
  return copy;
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
  const routes = sanitizeRoutes(value.routes);
  const serverHooks = sanitizeServerHooks(value.serverHooks);
  const jobHandlers = sanitizeJobHandlers(value.jobHandlers);
  const billingEventHandlers = sanitizeBillingEventHandlers(
    value.billingEventHandlers,
  );
  const wellKnown = sanitizeWellKnown(value.wellKnown);
  const auditActions = sanitizeAuditActions(value.auditActions);
  const manifest = withFields(value, {
    routes: routes.value,
    serverHooks: serverHooks.value,
    jobHandlers: jobHandlers.value,
    billingEventHandlers: billingEventHandlers.value,
    wellKnown: wellKnown.value,
    auditActions: auditActions.value,
  }) as ServerExtensionManifest;
  return {
    ok: true,
    manifest,
    warnings: [
      ...routes.warnings,
      ...serverHooks.warnings,
      ...jobHandlers.warnings,
      ...billingEventHandlers.warnings,
      ...wellKnown.warnings,
      ...auditActions.warnings,
    ],
  };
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
  const slots = sanitizeSlots(value.slots);
  const panel = sanitizePanel(value.panel);
  const auditActions = sanitizeAuditActions(value.auditActions);
  const manifest = withFields(value, {
    slots: slots.value,
    panel: panel.value,
    auditActions: auditActions.value,
  }) as ClientExtensionManifest;
  return {
    ok: true,
    manifest,
    warnings: [...slots.warnings, ...panel.warnings, ...auditActions.warnings],
  };
};

/** Reads `manifest` from an entry module, whatever the module's type. */
export const readManifestExport = (entry: unknown): unknown =>
  typeof entry === "object" && entry !== null
    ? (entry as { manifest?: unknown }).manifest
    : undefined;
