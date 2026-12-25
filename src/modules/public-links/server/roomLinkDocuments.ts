import { fetchAllRows, loadWholeLists } from "@/lib/pagedQuery";
import {
  fetchLinkAlcViewerSeeds,
  filterDataRoomContentByAlc,
  isAlcSeedEmpty,
} from "@/server/linkAlc";
import type { ServiceClient } from "./accessDecisionTypes";

/**
 * Which documents of a room a room link lets one viewer reach.
 *
 * The rule, for a document reached through a room link:
 * 1. The document exists and belongs to the link's room.
 * 2. The room is enabled.
 * 3. A link without per-viewer room permissions allows it at any folder depth.
 * 4. A link with them allows it by a rule on the document itself, or by a rule
 *    on any ancestor folder (a folder rule covers everything below it), judged
 *    on the room's whole folder tree loaded in pages.
 * 5. When the rules or the tree cannot be loaded the answer is "unavailable",
 *    never "allowed".
 * Operations on many documents apply the same rule to each document and leave
 * out the ones not allowed (`filterRoomLinkContent`).
 */

/** English answer for a room whose list could not load in full (V4). */
export const ROOM_LIST_FAILED_MESSAGE = "This room's files couldn't load.";

type ViewerSeeds = Awaited<ReturnType<typeof fetchLinkAlcViewerSeeds>>;

export type RoomLinkPermissions =
  { restricted: false } | { restricted: true; seeds: ViewerSeeds };

type FolderTreeRow = { id: string; parent_folder_id: string | null };

type WholeListsFailure = Extract<
  Awaited<ReturnType<typeof loadWholeLists<FolderTreeRow[]>>>,
  { ok: false }
>;

/** The room's whole folder tree (ids and parents), loaded in pages. */
export const loadRoomFolderTree = (
  supabase: ServiceClient,
  dataRoomId: string,
  message: string = ROOM_LIST_FAILED_MESSAGE,
) =>
  loadWholeLists(
    fetchAllRows<FolderTreeRow>((from, to) =>
      supabase
        .from("folders")
        .select("id, parent_folder_id")
        .eq("data_room_id", dataRoomId)
        .order("id", { ascending: true })
        .range(from, to),
    ),
    message,
  );

/**
 * The viewer's room permissions. `restricted` is whether the link has
 * per-viewer room rules (`isLinkAlcActive`). `ok: false` means the rules could
 * not be loaded; callers refuse.
 */
export const loadRoomLinkPermissions = async (
  supabase: ServiceClient,
  params: {
    restricted: boolean;
    linkId: string;
    workspaceId: string;
    viewerEmail: string;
  },
): Promise<{ ok: true; permissions: RoomLinkPermissions } | { ok: false }> => {
  if (!params.restricted) {
    return { ok: true, permissions: { restricted: false } };
  }
  try {
    const seeds = await fetchLinkAlcViewerSeeds(supabase, {
      linkId: params.linkId,
      workspaceId: params.workspaceId,
      viewerEmail: params.viewerEmail,
    });
    return { ok: true, permissions: { restricted: true, seeds } };
  } catch (error) {
    console.error("[public-link-access] Failed to load room permissions", {
      linkId: params.linkId,
      workspaceId: params.workspaceId,
      error,
    });
    return { ok: false };
  }
};

/** A restricted link whose rules grant this viewer nothing in the room. */
export const grantsNothing = (permissions: RoomLinkPermissions): boolean =>
  permissions.restricted && isAlcSeedEmpty(permissions.seeds);

export type RoomDocumentRuleResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: "not_in_room" | "room_disabled" | "not_permitted";
    }
  | {
      allowed: false;
      reason: "unavailable";
      failure: WholeListsFailure["failure"];
      error: WholeListsFailure["error"];
    };

/**
 * The nested-room rule for one document (see the top of this file).
 *
 * `room` is the room-status row when the caller has it; a disabled room
 * refuses every document. `folders` is the whole folder tree when the caller
 * already loaded it; otherwise the tree is loaded in pages, and only when a
 * folder rule has to be judged.
 */
export const isDocumentAllowedForRoomLink = async (params: {
  supabase: ServiceClient;
  dataRoomId: string;
  document: {
    id: string;
    data_room_id: string | null;
    folder_id: string | null;
  } | null;
  permissions: RoomLinkPermissions;
  room?: { is_disabled: boolean } | null;
  folders?: readonly FolderTreeRow[];
  treeFailureMessage?: string;
}): Promise<RoomDocumentRuleResult> => {
  const { document, permissions, dataRoomId } = params;
  if (!document || document.data_room_id !== dataRoomId) {
    return { allowed: false, reason: "not_in_room" };
  }
  if (params.room?.is_disabled) {
    return { allowed: false, reason: "room_disabled" };
  }
  if (!permissions.restricted) return { allowed: true };

  const { seeds } = permissions;
  if (seeds.roomAllowed) return { allowed: true };
  if (seeds.allowedDocumentSeedIds.has(document.id)) return { allowed: true };
  if (seeds.allowedFolderSeedIds.size === 0 || !document.folder_id) {
    return { allowed: false, reason: "not_permitted" };
  }

  // Folder rules are judged on the room's whole folder tree; a partial tree
  // would refuse files in folders past the first page.
  let folders: readonly FolderTreeRow[];
  if (params.folders) {
    folders = params.folders;
  } else {
    const tree = await loadRoomFolderTree(
      params.supabase,
      dataRoomId,
      params.treeFailureMessage,
    );
    if (!tree.ok) {
      return {
        allowed: false,
        reason: "unavailable",
        failure: tree.failure,
        error: tree.error,
      };
    }
    folders = tree.lists;
  }

  const { allowedDocumentIds } = filterDataRoomContentByAlc({
    folders: [...folders],
    documents: [{ id: document.id, folder_id: document.folder_id }],
    roomAllowed: seeds.roomAllowed,
    allowedFolderSeedIds: seeds.allowedFolderSeedIds,
    allowedDocumentSeedIds: seeds.allowedDocumentSeedIds,
  });
  return allowedDocumentIds.has(document.id)
    ? { allowed: true }
    : { allowed: false, reason: "not_permitted" };
};

/**
 * The same rule over whole lists: the folders and documents the viewer may
 * reach (folders on the path to an allowed document stay, so paths keep
 * their names). The lists must be the room's whole lists.
 */
export const filterRoomLinkContent = <
  TF extends FolderTreeRow,
  TD extends { id: string; folder_id: string | null },
>(params: {
  permissions: RoomLinkPermissions;
  folders: TF[];
  documents: TD[];
}): { folders: TF[]; documents: TD[] } => {
  if (!params.permissions.restricted) {
    return { folders: params.folders, documents: params.documents };
  }
  const { seeds } = params.permissions;
  const filtered = filterDataRoomContentByAlc({
    folders: params.folders,
    documents: params.documents,
    roomAllowed: seeds.roomAllowed,
    allowedFolderSeedIds: seeds.allowedFolderSeedIds,
    allowedDocumentSeedIds: seeds.allowedDocumentSeedIds,
  });
  return {
    folders: filtered.filteredFolders,
    documents: filtered.filteredDocuments,
  };
};
