import type { ClientExtensionManifest } from "@dockosha/extension-api";

/**
 * `@dockosha/premium/client` when no add-on is linked: no manifest, so no
 * screen, slot or viewer text is added.
 */
export const manifest: ClientExtensionManifest | null = null;
