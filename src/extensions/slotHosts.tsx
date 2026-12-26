"use client";

import type {
  DocumentsListActionsSlotContext,
  ExtensionSlotContexts,
  ExtensionSlotEntry,
  ExtensionSlotId,
  SettingsTabsSlotContext,
} from "@dockosha/extension-api";
import { useEffect, useMemo, useState } from "react";
import { paidFeatureSlotWrap } from "@/components/billing/PaidFeatureGate";
import { EmptyState } from "@/components/ui/empty-state";
import { useInstalledPaidFeatures } from "@/hooks/useInstalledPaidFeatures";
import { createSupabaseBrowserClient } from "@/lib/supabase/browserClient";
import {
  ExtensionSlotEntries,
  ExtensionSlotEntryView,
  useExtensionSlotEntries,
  useVisibleExtensionSlotEntries,
} from "./client";
import {
  hasSwitchedSettingsTab,
  visibleSettingsTabEntries,
} from "./settingsTabs";

/**
 * Hosts for the slots in existing screens: `settings.tabs` on the settings
 * screen, `data-room.actions` on a room's screen, `document.actions` on a
 * document's screen, `data-rooms.actions` on the list of rooms and
 * `documents.list-actions` above a list of documents. Without an add-on,
 * or when it leaves a slot empty, each renders nothing and asks nothing of
 * the server. An entry that waits for a feature (`hiddenUntilEnabled`) is
 * left out until the feature is on for the workspace. A control that names a paid feature sits behind the app's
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

// --- Groups of controls ----------------------------------------------------

type ActionGroupProps<Id extends ExtensionSlotId> = {
  id: Id;
  entries: readonly ExtensionSlotEntry<Id>[];
  context: ExtensionSlotContexts[Id];
  className: string;
};

/** The entries of one slot side by side, each behind its own feature gate. */
function ActionGroup<Id extends ExtensionSlotId>({
  id,
  entries,
  context,
  className,
}: ActionGroupProps<Id>) {
  const { workspaceId } = context;
  const wrap = useMemo(() => paidFeatureSlotWrap(workspaceId), [workspaceId]);
  return (
    <div role="group" aria-label="Add-on actions" className={className}>
      <ExtensionSlotEntries
        id={id}
        entries={entries}
        context={context}
        wrap={wrap}
      />
    </div>
  );
}

const TOOLBAR_GROUP_CLASS =
  "flex w-full flex-wrap items-center gap-2 sm:w-auto";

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
  const entries = useVisibleExtensionSlotEntries(
    "data-room.actions",
    workspaceId,
  );
  const context = useMemo(
    () => (workspaceId ? { workspaceId, dataRoomId, canEdit } : null),
    [workspaceId, dataRoomId, canEdit],
  );
  if (entries.length === 0 || !context) return null;
  return (
    <ActionGroup
      id="data-room.actions"
      entries={entries}
      context={context}
      className={TOOLBAR_GROUP_CLASS}
    />
  );
}

// --- data-rooms.actions ----------------------------------------------------

type DataRoomsActionsSlotProps = {
  workspaceId: string | null | undefined;
  /** Whether the member may create rooms, as the screen knows it. */
  canCreate: boolean;
};

/** The add-on's controls on the list of data rooms, after the app's own. */
export function DataRoomsActionsSlot({
  workspaceId,
  canCreate,
}: DataRoomsActionsSlotProps) {
  const entries = useVisibleExtensionSlotEntries(
    "data-rooms.actions",
    workspaceId,
  );
  const context = useMemo(
    () => (workspaceId ? { workspaceId, canCreate } : null),
    [workspaceId, canCreate],
  );
  if (entries.length === 0 || !context) return null;
  return (
    <ActionGroup
      id="data-rooms.actions"
      entries={entries}
      context={context}
      className={TOOLBAR_GROUP_CLASS}
    />
  );
}

// --- documents.list-actions ------------------------------------------------

type DocumentsListActionsSlotProps = Omit<
  DocumentsListActionsSlotContext,
  "workspaceId"
> & {
  workspaceId: string | null | undefined;
  className?: string;
};

/**
 * The add-on's controls above a list of documents. Pass id lists that keep
 * their identity while nothing changed, and a `refresh` from `useCallback`.
 */
export function DocumentsListActionsSlot({
  workspaceId,
  dataRoomId,
  folderId,
  selectedDocumentIds,
  uploadedDocumentIds,
  canEdit,
  refresh,
  className,
}: DocumentsListActionsSlotProps) {
  const entries = useVisibleExtensionSlotEntries(
    "documents.list-actions",
    workspaceId,
  );
  const context = useMemo(
    () =>
      workspaceId
        ? {
            workspaceId,
            dataRoomId,
            folderId,
            selectedDocumentIds,
            uploadedDocumentIds,
            canEdit,
            refresh,
          }
        : null,
    [
      workspaceId,
      dataRoomId,
      folderId,
      selectedDocumentIds,
      uploadedDocumentIds,
      canEdit,
      refresh,
    ],
  );
  if (entries.length === 0 || !context) return null;
  return (
    <ActionGroup
      id="documents.list-actions"
      entries={entries}
      context={context}
      className={className ?? TOOLBAR_GROUP_CLASS}
    />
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
  entries,
}: DocumentActionsSlotProps & {
  workspaceId: string;
  entries: readonly ExtensionSlotEntry<"document.actions">[];
}) {
  const { canEdit, isLoading } = useCanEditDocument(workspaceId, dataRoomId);
  const context = useMemo(
    () => ({ workspaceId, documentId, dataRoomId, canEdit }),
    [workspaceId, documentId, dataRoomId, canEdit],
  );
  // Wait for the edit right, so a control never shows edit actions it then
  // takes away.
  if (isLoading) return null;
  return (
    <ActionGroup
      id="document.actions"
      entries={entries}
      context={context}
      className={className ?? "flex flex-wrap items-center gap-2"}
    />
  );
}

/**
 * The add-on's controls on a document's screen. Reads the member's edit
 * right only when the add-on shows something here.
 */
export function DocumentActionsSlot(props: DocumentActionsSlotProps) {
  const entries = useVisibleExtensionSlotEntries(
    "document.actions",
    props.workspaceId,
  );
  if (entries.length === 0 || !props.workspaceId) return null;
  return (
    <DocumentActionsSlotBody
      {...props}
      workspaceId={props.workspaceId}
      entries={entries}
    />
  );
}
