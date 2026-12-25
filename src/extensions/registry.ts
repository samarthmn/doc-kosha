import "server-only";

import * as premiumServer from "@dockosha/premium/server";
import type {
  ExtensionRoute,
  ExtensionRoutePrefix,
  ExtensionScreenDeclaration,
  ServerExtensionManifest,
} from "@dockosha/extension-api";
import { processLogger } from "@/server/processLogger";
import { compileExtensionPath, type CompiledExtensionPath } from "./paths";
import { readManifestExport, validateServerManifest } from "./validate";

/**
 * Loads the add-on's server manifest once per server process. Without an
 * add-on, `@dockosha/premium/server` is the empty stub in
 * `src/extensions/none/`; with one, it is `.premium/server.js` (see
 * next.config.ts and tsconfig.json). An invalid or incompatible manifest is
 * logged once and treated as no add-on; a dropped version-2 entry is logged
 * once and the rest loads.
 */

export type ServerExtensionRegistry = {
  manifest: ServerExtensionManifest;
  routes: ReadonlyArray<{
    route: ExtensionRoute;
    path: CompiledExtensionPath;
    /** `x` for /api/x/, `v1` for /api/v1/. */
    prefix: ExtensionRoutePrefix;
  }>;
  screens: ReadonlyArray<{
    screen: ExtensionScreenDeclaration;
    path: CompiledExtensionPath;
  }>;
};

let loaded: { registry: ServerExtensionRegistry | null } | null = null;

const compile = (
  manifest: ServerExtensionManifest,
): ServerExtensionRegistry => ({
  manifest,
  // validateServerManifest has already checked every path.
  routes: (manifest.routes ?? []).map((route) => ({
    route,
    path: compileExtensionPath(route.path) ?? [],
    prefix: route.prefix ?? "x",
  })),
  screens: (manifest.screens ?? []).map((screen) => ({
    screen,
    path: compileExtensionPath(screen.path) ?? [],
  })),
});

const load = (): ServerExtensionRegistry | null => {
  let candidate: unknown;
  try {
    candidate = readManifestExport(premiumServer);
  } catch (error) {
    processLogger.error("[extensions] the add-on's server entry failed", {
      error,
    });
    return null;
  }
  if (candidate === null || candidate === undefined) return null;
  const result = validateServerManifest(candidate);
  if (!result.ok) {
    processLogger.error(
      `[extensions] ignoring the linked add-on: ${result.reason}. The app runs without it.`,
    );
    return null;
  }
  for (const warning of result.warnings) {
    processLogger.warn(
      `[extensions] dropped part of add-on ${result.manifest.id}: ${warning}`,
    );
  }
  processLogger.info(
    `[extensions] add-on ${result.manifest.id} ${result.manifest.revision} loaded`,
  );
  return compile(result.manifest);
};

export const getServerExtensionRegistry =
  (): ServerExtensionRegistry | null => {
    if (loaded === null) loaded = { registry: load() };
    return loaded.registry;
  };
