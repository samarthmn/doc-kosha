import "server-only";

import {
  PAID_FEATURE_KEYS,
  type PaidFeature,
} from "@/modules/billing/features";
import { isPaidFeatureInstalled } from "@/modules/billing/installedFeatures";
import { isPaidFeatureEnabled } from "@/modules/billing/server/featureAccess";

// Decided on the server for this build: a paid feature is listed only when
// its add-on is installed and its server switch is on for every workspace,
// so the standalone app claims none.
export const getOfferedPaidFeatures = (): readonly PaidFeature[] =>
  PAID_FEATURE_KEYS.filter(
    (feature) =>
      isPaidFeatureInstalled(feature) && isPaidFeatureEnabled(feature),
  );
