import "server-only";

import { installedExtensionFeatures } from "@/extensions/server";
import { isPaidFeature, type PaidFeature } from "./features";

// Server-side: which paid features have their add-on installed in this build.
// The answer comes from the add-on registry (src/extensions/server.ts). The
// standalone app links no add-on, so it installs none and no paid control is
// ever offered without the code that serves it. Only keys in the paid-feature
// catalogue count: an add-on cannot switch on a feature Core does not know.
export const installedPaidFeatures = (): readonly PaidFeature[] =>
  installedExtensionFeatures().filter(isPaidFeature);

export const isPaidFeatureInstalled = (feature: string): boolean =>
  isPaidFeature(feature) && installedPaidFeatures().includes(feature);
