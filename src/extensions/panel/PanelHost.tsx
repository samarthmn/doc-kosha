"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useInstalledPaidFeatures } from "@/hooks/useInstalledPaidFeatures";
import { useGlobalStore } from "@/providers/globalStoreProvider";
import { getClientExtension } from "../client";
import { visibleEntries } from "../slotVisibility";
import { lendRouter } from "./app";
import { panelStore } from "./store";

/**
 * Lives once in the signed-in layout, outside of what is built anew between
 * sections. It lends the add-on's components the router and decides whether
 * the add-on's panel is there for the current workspace.
 */
export function ExtensionPanelHost() {
  const router = useRouter();
  useEffect(() => lendRouter(router), [router]);

  const workspaceId = useGlobalStore((store) => store.currentWorkspaceId);
  const declared = getClientExtension()?.panel ?? null;
  const features = useInstalledPaidFeatures(
    declared?.hiddenUntilEnabled ? workspaceId : null,
  );
  const panel =
    declared && visibleEntries([declared], features).length > 0
      ? declared
      : null;
  useEffect(() => {
    panelStore.setState({ panel });
    return () => panelStore.setState({ panel: null });
  }, [panel]);

  return null;
}
