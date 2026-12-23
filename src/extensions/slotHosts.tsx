"use client";

import type {
  ExtensionSlotEntry,
  SettingsTabsSlotContext,
} from "@dockosha/extension-api";
import { useEffect, useMemo, useState } from "react";
import { paidFeatureSlotWrap } from "@/components/billing/PaidFeatureGate";
import { EmptyState } from "@/components/ui/empty-state";
import { useInstalledPaidFeatures } from "@/hooks/useInstalledPaidFeatures";
import { createSupabaseBrowserClient } from "@/lib/supabase/browserClient";
import {
  ExtensionSlot,
  ExtensionSlotEntryView,
  useExtensionSlotEntries,
  useExtensionSlotFilled,
} from "./client";
import {
  hasSwitchedSettingsTab,
  visibleSettingsTabEntries,
} from "./settingsTabs";

/**
 * Hosts for the version-2 slots in existing screens (Pre-AI, item 6):
 * `settings.tabs` on the settings screen, `data-room.actions` on a room's
 * screen and `document.actions` on a document's screen. Without an add-on,
 * or when it leaves a slot empty, each renders nothing and asks nothing of
 * the server. A control that names a paid feature sits behind the app's
 * paid-feature gate. The contexts only shape what a control shows: every
 * route the control calls checks the member's rights again.
 */

// --- settings.tabs ---------------------------------------------------------

/** Add-on tabs live under `?tab=addon-<entry id>`, apart from the app's own. */
export const EXTENSION_SETTINGS_TAB_PREFIX = "addon-";

export type ExtensionSettingsTab = {
  /** The tab's value in the address (`?tab=`). */
  value: string;
  label: string;
  entry: ExtensionSlotEntry<"settings.tabs">;
};

/**
 * The add-on's settings tabs, in order. The registry keeps only entries
 * with a valid, unique id and a label, so every value here is unique. A tab
 * that waits for a feature's server switch (`hiddenUntilEnabled`) is left out
 * until the server says the switch is on; only such a tab asks the server.
 */
export const useExtensionSettingsTabs = (
  workspaceId: string | null,
): readonly ExtensionSettingsTab[] => {
  const entries = useExtensionSlotEntries("settings.tabs");
  const { installed: enabledFeatures } = useInstalledPaidFeatures(
    hasSwitchedSettingsTab(entries) ? workspaceId : null,
  );
  return useMemo(
    () =>
      visibleSettingsTabEntries(entries, enabledFeatures).flatMap((entry) =>
        entry.id && entry.label
          ? [
              {
                value: `${EXTENSION_SETTINGS_TAB_PREFIX}${entry.id}`,
                label: entry.label,
                entry,
              },
            ]
          : [],
      ),
    [entries, enabledFeatures],
  );
};

/** The add-on tab the address names, or null for one of the app's tabs. */
export const resolveExtensionSettingsTab = (
  searchParams: Pick<URLSearchParams, "get">,
  tabs: readonly ExtensionSettingsTab[],
): string | null => {
  const wanted = searchParams.get("tab");
  return tabs.some((tab) => tab.value === wanted) ? wanted : null;
};

type ExtensionSettingsTabPanelProps = {
  tab: ExtensionSettingsTab;
  workspaceId: string | null;
  isOwner: boolean;
  /** True while the member's role is still being read. */
  isLoading: boolean;
};

/** One add-on settings tab's content, inside its own error boundary. */
export function ExtensionSettingsTabPanel({
  tab,
  workspaceId,
  isOwner,
  isLoading,
}: ExtensionSettingsTabPanelProps) {
  const wrap = useMemo(() => paidFeatureSlotWrap(workspaceId), [workspaceId]);
  if (!workspaceId) {
    return (
      <EmptyState
        title="No workspace selected"
        description="Choose a workspace to see these settings."
      />
    );
  }
  if (isLoading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="h-24 animate-pulse rounded-lg border border-border/60 bg-card/40 motion-reduce:animate-none"
      >
        <span className="sr-only">Loading {tab.label}</span>
      </div>
    );
  }
  const context: SettingsTabsSlotContext = { workspaceId, isOwner };
  return (
    <>
      {wrap(
        <ExtensionSlotEntryView
          id="settings.tabs"
          entry={tab.entry}
          context={context}
        />,
        tab.entry,
      )}
    </>
  );
}

// --- data-room.actions -----------------------------------------------------

type DataRoomActionsSlotProps = {
  workspaceId: string | null | undefined;
  dataRoomId: string;
  /** Whether the member may edit the room, as the screen knows it. */
  canEdit: boolean;
};

/** The add-on's controls on a data room's screen, after the app's own. */
export function DataRoomActionsSlot({
  workspaceId,
  dataRoomId,
  canEdit,
}: DataRoomActionsSlotProps) {
  const filled = useExtensionSlotFilled("data-room.actions");
  const wrap = useMemo(() => paidFeatureSlotWrap(workspaceId), [workspaceId]);
  const context = useMemo(
    () => (workspaceId ? { workspaceId, dataRoomId, canEdit } : null),
    [workspaceId, dataRoomId, canEdit],
  );
  if (!filled || !context) return null;
  return (
    <div
      role="group"
      aria-label="Add-on actions"
      className="flex w-full flex-wrap items-center gap-2 sm:w-auto"
    >
      <ExtensionSlot id="data-room.actions" context={context} wrap={wrap} />
    </div>
  );
}

// --- document.actions ------------------------------------------------------

type DocumentActionsSlotProps = {
  workspaceId: string | null | undefined;
  documentId: string;
  dataRoomId: string | null;
  className?: string;
};

/**
 * Whether the signed-in member may edit the document: the room's edit right
 * inside a room, the workspace documents' edit right outside. False while
 * loading and on any error.
 */
const useCanEditDocument = (
  workspaceId: string | null,
  dataRoomId: string | null,
): { canEdit: boolean; isLoading: boolean } => {
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const [state, setState] = useState({ canEdit: false, isLoading: true });

  useEffect(() => {
    let cancelled = false;
    if (!workspaceId) {
      setState({ canEdit: false, isLoading: false });
      return;
    }
    setState({ canEdit: false, isLoading: true });
    const check = dataRoomId
      ? supabase.rpc("can_edit_data_room", {
          ws: workspaceId,
          room_id: dataRoomId,
        })
      : supabase.rpc("can_edit_workspace_documents", { ws: workspaceId });
    void Promise.resolve(check)
      .then(({ data, error }) => {
        if (!cancelled) {
          setState({ canEdit: !error && data === true, isLoading: false });
        }
      })
      .catch((error: unknown) => {
        console.error("[extensions] document edit check failed", error);
        if (!cancelled) setState({ canEdit: false, isLoading: false });
      });
    return () => {
      cancelled = true;
    };
  }, [supabase, workspaceId, dataRoomId]);

  return state;
};

function DocumentActionsSlotBody({
  workspaceId,
  documentId,
  dataRoomId,
  className,
}: DocumentActionsSlotProps & { workspaceId: string }) {
  const { canEdit, isLoading } = useCanEditDocument(workspaceId, dataRoomId);
  const wrap = useMemo(() => paidFeatureSlotWrap(workspaceId), [workspaceId]);
  const context = useMemo(
    () => ({ workspaceId, documentId, dataRoomId, canEdit }),
    [workspaceId, documentId, dataRoomId, canEdit],
  );
  // Wait for the edit right, so a control never shows edit actions it then
  // takes away.
  if (isLoading) return null;
  return (
    <div
      role="group"
      aria-label="Add-on actions"
      className={className ?? "flex flex-wrap items-center gap-2"}
    >
      <ExtensionSlot id="document.actions" context={context} wrap={wrap} />
    </div>
  );
}

/**
 * The add-on's controls on a document's screen. Reads the member's edit
 * right only when the add-on fills the slot.
 */
export function DocumentActionsSlot(props: DocumentActionsSlotProps) {
  const filled = useExtensionSlotFilled("document.actions");
  if (!filled || !props.workspaceId) return null;
  return <DocumentActionsSlotBody {...props} workspaceId={props.workspaceId} />;
}
