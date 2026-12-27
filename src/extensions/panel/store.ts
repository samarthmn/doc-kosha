import type {
  ExtensionJsonObject,
  ExtensionNamed,
  ExtensionPageMark,
  ExtensionPanel,
  ExtensionPanelDock,
  ExtensionPlace,
} from "@dockosha/extension-api";
import { createStore } from "zustand/vanilla";

/**
 * What the app and the add-on's panel tell each other: where the person is,
 * whether the panel is open and where it stands, and which page of a document
 * was asked for. One store for the browser tab. It is written only in effects
 * and event handlers, so nothing of one person stays on the server. Without
 * an add-on nobody reads it.
 */

/** A page of a document that `app.openDocument` asked for. */
export type DocumentOpenRequest = {
  readonly documentId: string;
  readonly dataRoomId: string | null;
  /** Counts from 1; null when only the document was asked for. */
  readonly pageNumber: number | null;
  readonly marks: Promise<readonly ExtensionPageMark[]> | null;
};

/** What open pages say about themselves, from the outside in. */
export type PlaceLayers = {
  dataRoom: { workspaceId: string; dataRoom: ExtensionNamed } | null;
  files: {
    workspaceId: string;
    dataRoomId: string | null;
    folder: { id: string; name: string | null } | null;
  } | null;
  document: {
    workspaceId: string;
    dataRoomId: string | null;
    document: ExtensionNamed;
    folder: ExtensionNamed | null;
  } | null;
};

type PanelState = {
  /** The add-on's panel when this workspace shows it, else null. */
  panel: ExtensionPanel | null;
  isOpen: boolean;
  request: ExtensionJsonObject | null;
  /** Null while the panel is not on the screen. */
  dock: ExtensionPanelDock | null;
  /** The place in a document's page that takes the panel. */
  documentDock: HTMLElement | null;
  /** The panel leaves the page less than 768 px. */
  isPageNarrow: boolean;
  layers: PlaceLayers;
  filesChanged: number;
  openRequest: DocumentOpenRequest | null;
};

export const panelStore = createStore<PanelState>()(() => ({
  panel: null,
  isOpen: false,
  request: null,
  dock: null,
  documentDock: null,
  isPageNarrow: false,
  layers: { dataRoom: null, files: null, document: null },
  filesChanged: 0,
  openRequest: null,
}));

type CurrentPlace = {
  workspaceId: string;
  place: Omit<ExtensionPlace, "reached">;
};

/** The place the open page names, or null when it has none or not yet. */
export const resolveCurrentPlace = ({
  dataRoom: room,
  files,
  document,
}: PlaceLayers): CurrentPlace | null => {
  const page = document ?? files;
  if (!page) {
    return room
      ? {
          workspaceId: room.workspaceId,
          place: { dataRoom: room.dataRoom, folder: null, document: null },
        }
      : null;
  }
  const { workspaceId, dataRoomId, folder } = page;
  const dataRoom =
    room && room.dataRoom.id === dataRoomId ? room.dataRoom : null;
  // The page is in a room whose name is not known, or in a folder like that.
  if (dataRoomId !== null && dataRoom === null) return null;
  if (folder && folder.name === null) return null;
  return {
    workspaceId,
    place: {
      dataRoom,
      folder: folder ? { id: folder.id, name: folder.name ?? "" } : null,
      document: document ? document.document : null,
    },
  };
};
