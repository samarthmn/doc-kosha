import "server-only";

import { installedExtensionFeatures } from "@/extensions/server";
import {
  isCoreNativeFeature,
  isPaidFeature,
  PAID_FEATURE_KEYS,
  type PaidFeature,
} from "./features";

// Server-side: which paid features are installed in this build. A feature
// Core serves itself (coreNative in the catalogue) is always installed; any
// other is installed only when the add-on registry (src/extensions/server.ts)
// lists its key. The standalone app links no add-on, so it installs no
// add-on feature and no paid control is ever offered without the code that
// serves it. Only keys in the paid-feature catalogue count: an add-on cannot
// switch on a feature Core does not know.
export const installedPaidFeatures = (): readonly PaidFeature[] => {
  const fromAddOn = installedExtensionFeatures();
  return PAID_FEATURE_KEYS.filter(
    (feature) => isCoreNativeFeature(feature) || fromAddOn.includes(feature),
  );
};

export const isPaidFeatureInstalled = (feature: string): boolean =>
  isPaidFeature(feature) && installedPaidFeatures().includes(feature);
