"use client";

import { useEffect, useState } from "react";
import { z } from "zod";

import {
  PAID_FEATURE_KEYS,
  type PaidFeature,
} from "@/modules/billing/features";

// Which paid features are installed and switched on in this build, as the
// server reports it in GET /api/billing/features. Plan lists use it so they
// never advertise a feature the build cannot serve or the server has turned
// off. Any failure answers "none".

const ResponseSchema = z.object({
  features: z.record(
    z.string(),
    z.object({ installed: z.boolean(), enabled: z.boolean() }),
  ),
});

const NONE: readonly PaidFeature[] = [];

type UseInstalledPaidFeaturesResult = {
  installed: readonly PaidFeature[];
  isLoading: boolean;
};

type LoadedState = {
  workspaceId: string;
  installed: readonly PaidFeature[];
};

export const useInstalledPaidFeatures = (
  workspaceId: string | null | undefined,
): UseInstalledPaidFeaturesResult => {
  const [loaded, setLoaded] = useState<LoadedState | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    const controller = new AbortController();
    const load = async () => {
      let installed: readonly PaidFeature[] = NONE;
      try {
        const params = new URLSearchParams({ workspaceId });
        const res = await fetch(`/api/billing/features?${params.toString()}`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (res.ok) {
          const parsed = ResponseSchema.safeParse(await res.json());
          if (parsed.success) {
            installed = PAID_FEATURE_KEYS.filter(
              (feature) =>
                parsed.data.features[feature]?.installed === true &&
                parsed.data.features[feature]?.enabled === true,
            );
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        console.warn("[billing] failed to load installed paid features", err);
      }
      if (!controller.signal.aborted) setLoaded({ workspaceId, installed });
    };
    void load();
    return () => controller.abort();
  }, [workspaceId]);

  if (!workspaceId) return { installed: NONE, isLoading: false };
  if (loaded?.workspaceId !== workspaceId) {
    return { installed: NONE, isLoading: true };
  }
  return { installed: loaded.installed, isLoading: false };
};
