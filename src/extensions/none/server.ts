import type { ServerExtensionManifest } from "@dockosha/extension-api";

/**
 * `@dockosha/premium/server` when no add-on is linked: no manifest, so every
 * extension point is empty and the app runs on its own.
 */
export const manifest: ServerExtensionManifest | null = null;
