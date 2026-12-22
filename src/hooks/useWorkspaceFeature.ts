import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

import type { PaidFeature } from "@/modules/billing/features";

// Reads the server's decision for one paid feature from
// GET /api/billing/features. The browser never decides access: every value
// starts false and stays false on any error, and the server re-checks access
// on every paid action.

type UseWorkspaceFeatureResult = {
  entitled: boolean;
  installed: boolean;
  enabled: boolean;
  isOwner: boolean;
  isLoading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
};

const FeatureAccessSchema = z.object({
  entitled: z.boolean(),
  installed: z.boolean(),
  enabled: z.boolean(),
  isOwner: z.boolean(),
});

const ResponseSchema = z.object({
  features: z.record(z.string(), FeatureAccessSchema),
});

type FeatureState = {
  entitled: boolean;
  installed: boolean;
  enabled: boolean;
  isOwner: boolean;
};

const NO_ACCESS: FeatureState = {
  entitled: false,
  installed: false,
  enabled: false,
  isOwner: false,
};

export const useWorkspaceFeature = (
  workspaceId: string | null | undefined,
  feature: PaidFeature,
): UseWorkspaceFeatureResult => {
  const [state, setState] = useState<FeatureState>(NO_ACCESS);
  const [isLoading, setIsLoading] = useState<boolean>(!!workspaceId);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!workspaceId) {
        setState(NO_ACCESS);
        setError(null);
        setIsLoading(false);
        return;
      }

      setIsLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ workspaceId });
        const res = await fetch(`/api/billing/features?${params.toString()}`, {
          method: "GET",
          cache: "no-store",
          signal,
        });
        if (signal?.aborted) return;
        if (!res.ok) {
          setState(NO_ACCESS);
          setError(
            res.status === 401 || res.status === 403
              ? "You do not have access to this workspace."
              : "Could not check plan features.",
          );
          return;
        }
        const parsed = ResponseSchema.safeParse(await res.json());
        if (signal?.aborted) return;
        if (!parsed.success) {
          setState(NO_ACCESS);
          setError("Could not check plan features.");
          return;
        }
        setState(parsed.data.features[feature] ?? NO_ACCESS);
      } catch (err) {
        if (signal?.aborted) return;
        console.error("[workspace-feature] failed to load", err);
        setState(NO_ACCESS);
        setError("Could not check plan features.");
      } finally {
        if (!signal?.aborted) setIsLoading(false);
      }
    },
    [workspaceId, feature],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const refetch = useCallback(() => load(), [load]);

  return { ...state, isLoading, error, refetch };
};
