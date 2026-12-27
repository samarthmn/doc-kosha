"use client";

import type {
  DocumentsListActionsSlotContext,
  DocumentsRowActionsSlotContext,
  ExtensionSlotContexts,
  ExtensionSlotEntry,
  ExtensionSlotId,
  SettingsTabsSlotContext,
} from "@dockosha/extension-api";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState, type DragEvent } from "react";
import { paidFeatureSlotWrap } from "@/components/billing/PaidFeatureGate";
import { EmptyState } from "@/components/ui/empty-state";
import { useInstalledPaidFeatures } from "@/hooks/useInstalledPaidFeatures";
import { createSupabaseBrowserClient } from "@/lib/supabase/browserClient";
import { cn } from "@/lib/utils";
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
 * document's screen, `document.redaction-actions` below its redaction button,
 * `data-rooms.actions` on the list of rooms, `documents.list-actions` above a
 * list of documents, and `data-rooms.row-actions` and `documents.row-actions`
 * in their rows. Without an add-on, or when it leaves a slot empty, each
 * renders nothing and asks nothing of the server. An entry that waits for a
 * feature (`hiddenUntilEnabled`, `hiddenUntilAllowed`) is left out until the
 * workspace has it. A control that names a paid feature sits behind the app's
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
 * that waits for a feature (`hiddenUntilEnabled`, `hiddenUntilAllowed`) is left
 * out until the server says it is there; only such a tab asks the server.
 */
export const useExtensionSettingsTabs = (
  workspaceId: string | null,
): readonly ExtensionSettingsTab[] => {
  const entries = useExtensionSlotEntries("settings.tabs");
  const features = useInstalledPaidFeatures(
    hasSwitchedSettingsTab(entries) ? workspaceId : null,
  );
  return useMemo(
    () =>
      visibleSettingsTabEntries(entries, features).flatMap((entry) =>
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
    [entries, features],
  );
};

/**
 * The add-on tab the address names, by its id or an old one (`aliases`), or
 * null for one of the app's tabs.
 */
export const resolveExtensionSettingsTab = (
  searchParams: Pick<URLSearchParams, "get">,
  tabs: readonly ExtensionSettingsTab[],
): string | null => {
  const wanted = searchParams.get("tab");
  if (!wanted?.startsWith(EXTENSION_SETTINGS_TAB_PREFIX)) return null;
  if (tabs.some((tab) => tab.value === wanted)) return wanted;
  const id = wanted.slice(EXTENSION_SETTINGS_TAB_PREFIX.length);
  return tabs.find((tab) => tab.entry.aliases?.includes(id))?.value ?? null;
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

// --- document.redaction-actions --------------------------------------------

// It brings the document viewer along, which the other hosts do not need.
const RedactionReviewDialog = dynamic(
  () =>
    import("@/components/documents/redaction/RedactionReviewDialog").then(
      (module) => module.RedactionReviewDialog,
    ),
  { ssr: false },
);

type DocumentRedactionActionsSlotProps = {
  workspaceId: string;
  document: { id: string; name: string };
  dataRoomId: string | null;
  /** The file has a PDF to redact now (`getRedactionReadiness`). */
  isReady: boolean;
  /** The page for redacting by hand. */
  redactionPath: string;
  className?: string;
};

function DocumentRedactionActionsSlotBody({
  workspaceId,
  document,
  dataRoomId,
  isReady,
  redactionPath,
  className,
  entries,
}: DocumentRedactionActionsSlotProps & {
  entries: readonly ExtensionSlotEntry<"document.redaction-actions">[];
}) {
  const { canEdit } = useCanEditDocument(workspaceId, dataRoomId);
  const { id, name } = document;
  const canRedact = canEdit && isReady;
  const context = useMemo(
    () => ({
      workspaceId,
      document: { id, name },
      dataRoomId,
      canRedact,
      redactionPath,
      RedactionReviewDialog,
    }),
    [workspaceId, id, name, dataRoomId, canRedact, redactionPath],
  );
  return (
    <ActionGroup
      id="document.redaction-actions"
      entries={entries}
      context={context}
      className={cn(
        className ?? "flex flex-wrap items-center gap-2",
        "empty:hidden",
      )}
    />
  );
}

/**
 * The add-on's controls below "Redact Document". Draw it inside
 * `InternalDocumentViewerProvider`: the review dialog takes the document from
 * there. The controls stay while a new version is loaded, so an open dialog
 * does not go away with it.
 */
export function DocumentRedactionActionsSlot(
  props: DocumentRedactionActionsSlotProps,
) {
  const entries = useVisibleExtensionSlotEntries(
    "document.redaction-actions",
    props.workspaceId,
  );
  if (entries.length === 0) return null;
  return <DocumentRedactionActionsSlotBody {...props} entries={entries} />;
}

// --- Rows of the lists -----------------------------------------------------

type RowActionsSlotId = "data-rooms.row-actions" | "documents.row-actions";

type RowActionsProps<Id extends RowActionsSlotId> = {
  id: Id;
  entries: readonly ExtensionSlotEntry<Id>[];
  context: ExtensionSlotContexts[Id];
  className?: string;
};

const stopPropagation = (event: { stopPropagation: () => void }): void =>
  event.stopPropagation();

const refuseDrag = (event: DragEvent): void => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * One row's controls. A click, a key or a drag that starts here is not one of
 * the row. The browser starts a drag on the nearest element that can be
 * dragged, so this one can be, and refuses.
 */
function RowActions<Id extends RowActionsSlotId>({
  id,
  entries,
  context,
  className,
}: RowActionsProps<Id>) {
  const { workspaceId } = context;
  const wrap = useMemo(() => paidFeatureSlotWrap(workspaceId), [workspaceId]);
  return (
    <div
      className={cn("inline-flex shrink-0 items-center gap-1", className)}
      draggable
      onDragStart={refuseDrag}
      onClick={stopPropagation}
      onDoubleClick={stopPropagation}
      onKeyDown={stopPropagation}
      onPointerDown={stopPropagation}
    >
      <ExtensionSlotEntries
        id={id}
        entries={entries}
        context={context}
        wrap={wrap}
      />
    </div>
  );
}

/** The entries for the rows of the list of rooms. Call it once for a list. */
export const useDataRoomRowActions = (
  workspaceId: string | null | undefined,
): readonly ExtensionSlotEntry<"data-rooms.row-actions">[] =>
  useVisibleExtensionSlotEntries("data-rooms.row-actions", workspaceId);

type DataRoomRowActionsProps = {
  /** From `useDataRoomRowActions`. */
  entries: readonly ExtensionSlotEntry<"data-rooms.row-actions">[];
  workspaceId: string;
  dataRoom: { id: string; name: string };
  className?: string;
};

/** The add-on's controls in one room's card or row, before its menu. */
export function DataRoomRowActions({
  entries,
  workspaceId,
  dataRoom: { id, name },
  className,
}: DataRoomRowActionsProps) {
  const context = useMemo(
    () => ({ workspaceId, item: { kind: "data_room" as const, id, name } }),
    [workspaceId, id, name],
  );
  if (entries.length === 0) return null;
  return (
    <RowActions
      id="data-rooms.row-actions"
      entries={entries}
      context={context}
      className={className}
    />
  );
}

/** The entries for the rows of a list of files. Call it once for a list. */
export const useDocumentRowActions = (
  workspaceId: string | null | undefined,
): readonly ExtensionSlotEntry<"documents.row-actions">[] =>
  useVisibleExtensionSlotEntries("documents.row-actions", workspaceId);

type DocumentRowActionsProps = {
  /** From `useDocumentRowActions`. */
  entries: readonly ExtensionSlotEntry<"documents.row-actions">[];
  workspaceId: string;
  /** Null for the library. */
  dataRoomId: string | null;
  item: DocumentsRowActionsSlotContext["item"];
  className?: string;
};

/** The add-on's controls in one file's or folder's card or row. */
export function DocumentRowActions({
  entries,
  workspaceId,
  dataRoomId,
  item: { kind, id, name },
  className,
}: DocumentRowActionsProps) {
  const context = useMemo(
    () => ({ workspaceId, dataRoomId, item: { kind, id, name } }),
    [workspaceId, dataRoomId, kind, id, name],
  );
  if (entries.length === 0) return null;
  return (
    <RowActions
      id="documents.row-actions"
      entries={entries}
      context={context}
      className={className}
    />
  );
}
