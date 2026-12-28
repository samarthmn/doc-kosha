"use client";

import type {
  ExtensionPanel,
  ExtensionPanelDock,
} from "@dockosha/extension-api";
import { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import {
  isPanelShown,
  panelStore,
  type DocumentOpenRequest,
  type PlaceLayers,
} from "./store";

/**
 * What the app's pages use of the add-on's panel. Pages say where the person
 * is and that files changed; the document page also takes page requests. The
 * panel itself is drawn by `PanelFrame.tsx`. Without an add-on all of this
 * shows nothing and asks nothing of the server.
 */

export type { DocumentOpenRequest };

// --- Where the person is ---------------------------------------------------

const usePlaceLayer = <Key extends keyof PlaceLayers>(
  key: Key,
  layer: PlaceLayers[Key],
): void => {
  useEffect(() => {
    if (!layer) return;
    panelStore.setState(({ layers }) => ({
      layers: { ...layers, [key]: layer },
    }));
    return () => {
      // The next page may have spoken already.
      panelStore.setState(({ layers }) =>
        layers[key] === layer ? { layers: { ...layers, [key]: null } } : {},
      );
    };
  }, [key, layer]);
};

/** Every page of a data room. `DataRoomProvider` calls it for all of them. */
export const usePublishDataRoomPlace = ({
  workspaceId,
  id,
  name,
}: {
  workspaceId: string;
  id: string;
  name: string;
}): void => {
  const layer = useMemo(
    () => ({ workspaceId, dataRoom: { id, name } }),
    [workspaceId, id, name],
  );
  usePlaceLayer("dataRoom", layer);
};

/**
 * A list of files: the top of the library or of a room (`folder: null`), or
 * an open folder. While the folder's name is not known yet, give its id with
 * the name null, and do not say `folder: null`. Nothing is published while
 * `workspaceId` is null.
 */
export const usePublishFolderPlace = ({
  workspaceId,
  dataRoomId,
  folder,
}: {
  workspaceId: string | null;
  /** Null for the library. */
  dataRoomId: string | null;
  folder: { id: string; name: string | null } | null;
}): void => {
  const folderId = folder?.id ?? null;
  const folderName = folder?.name ?? null;
  const layer = useMemo(
    () =>
      workspaceId
        ? {
            workspaceId,
            dataRoomId,
            folder: folderId ? { id: folderId, name: folderName } : null,
          }
        : null,
    [workspaceId, dataRoomId, folderId, folderName],
  );
  usePlaceLayer("files", layer);
};

/** An open document, on all its tabs. */
export const usePublishDocumentPlace = ({
  workspaceId,
  dataRoomId,
  document,
  folder = null,
}: {
  workspaceId: string;
  dataRoomId: string | null;
  document: { id: string; name: string };
  /** The folder it lies in, when the page knows its name. */
  folder?: { id: string; name: string } | null;
}): void => {
  const { id, name } = document;
  const folderId = folder?.id ?? null;
  const folderName = folder?.name ?? "";
  const layer = useMemo(
    () => ({
      workspaceId,
      dataRoomId,
      document: { id, name },
      folder: folderId ? { id: folderId, name: folderName } : null,
    }),
    [workspaceId, dataRoomId, id, name, folderId, folderName],
  );
  usePlaceLayer("document", layer);
};

/**
 * Tells the panel that files or folders changed. Call it once after a change
 * was stored: replaced, restored, redacted, deleted, moved, renamed, folder
 * made. The panel hears about uploads by itself.
 */
export const announceFilesChanged = (): void => {
  panelStore.setState(({ filesChanged }) => ({
    filesChanged: filesChanged + 1,
  }));
};

// --- The document page -----------------------------------------------------

/**
 * The page the panel asked for in this document, or null. A new object for
 * each `app.openDocument`, so an effect on it runs again when the same source
 * is clicked twice.
 */
export const useDocumentOpenRequest = (
  documentId: string,
): DocumentOpenRequest | null =>
  useStore(panelStore, ({ openRequest }) =>
    openRequest?.documentId === documentId ? openRequest : null,
  );

// --- The panel -------------------------------------------------------------

type ExtensionPanelState = {
  /** Null when there is no panel here. */
  panel: ExtensionPanel | null;
  isOpen: boolean;
  /** Where the open panel stands; null while it is closed. */
  dock: ExtensionPanelDock | null;
};

/** Whether the add-on has a panel for this workspace, and where it stands. */
export const useExtensionPanel = (): ExtensionPanelState => {
  const panel = useStore(panelStore, (state) => state.panel);
  const isOpen = useStore(panelStore, isPanelShown);
  const dock = useStore(panelStore, (state) => state.dock);
  return {
    panel,
    isOpen,
    dock: isOpen ? dock : null,
  };
};

/**
 * For what stands at the edges of the window. `isCovering`: the panel is over
 * the whole screen, and nothing behind it can be used. `inset`: what it takes
 * at the right side, in px.
 */
export const usePanelEdges = (): { isCovering: boolean; inset: number } => ({
  isCovering: useStore(panelStore, ({ dock }) => dock === "cover"),
  inset: useStore(panelStore, (state) => state.inset),
});

/**
 * Whether the open panel leaves the page less than 768 px, so that a wide
 * screen has a narrow page. For styles use the Tailwind variant
 * `page-narrow:` instead. Always false without a panel.
 */
export const useIsPageNarrow = (): boolean =>
  useStore(panelStore, (state) => state.isPageNarrow);
