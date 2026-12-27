"use client";

import { useEffect, useState } from "react";
import { z } from "zod";

import {
  PAID_FEATURE_KEYS,
  type PaidFeature,
} from "@/modules/billing/features";

// Which paid features are installed in this build and switched on, as the
// server reports it in GET /api/billing/features. Any failure answers "none".
// - `installed`: on for this workspace. Screens use it to show the add-on's
//   controls.
// - `allowed`: on for this workspace and in its plan.
// - `listed`: on for every workspace. Plan lists use it, so they never
//   advertise a feature the build cannot serve, the server has turned off, or
//   only some workspaces have.

const ResponseSchema = z.object({
  features: z.record(
    z.string(),
    z.object({
      entitled: z.boolean().default(false),
      installed: z.boolean(),
      enabled: z.boolean(),
      openToEveryone: z.boolean().default(false),
    }),
  ),
});

type PaidFeatureLists = {
  installed: readonly PaidFeature[];
  allowed: readonly PaidFeature[];
  listed: readonly PaidFeature[];
};

type UseInstalledPaidFeaturesResult = PaidFeatureLists & {
  isLoading: boolean;
};

type LoadedState = PaidFeatureLists & { workspaceId: string };

const NONE: readonly PaidFeature[] = [];
const NO_LISTS: PaidFeatureLists = {
  installed: NONE,
  allowed: NONE,
  listed: NONE,
};

export const useInstalledPaidFeatures = (
  workspaceId: string | null | undefined,
): UseInstalledPaidFeaturesResult => {
  const [loaded, setLoaded] = useState<LoadedState | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    const controller = new AbortController();
    const load = async () => {
      let lists: PaidFeatureLists = NO_LISTS;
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
            const { features } = parsed.data;
            const installed = PAID_FEATURE_KEYS.filter(
              (feature) =>
                features[feature]?.installed === true &&
                features[feature]?.enabled === true,
            );
            lists = {
              installed,
              allowed: installed.filter(
                (feature) => features[feature]?.entitled === true,
              ),
              listed: installed.filter(
                (feature) => features[feature]?.openToEveryone === true,
              ),
            };
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        console.warn("[billing] failed to load installed paid features", err);
      }
      if (!controller.signal.aborted) setLoaded({ workspaceId, ...lists });
    };
    void load();
    return () => controller.abort();
  }, [workspaceId]);

  if (!workspaceId) return { ...NO_LISTS, isLoading: false };
  if (loaded?.workspaceId !== workspaceId) {
    return { ...NO_LISTS, isLoading: true };
  }
  return {
    installed: loaded.installed,
    allowed: loaded.allowed,
    listed: loaded.listed,
    isLoading: false,
  };
};
