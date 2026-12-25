import "server-only";

import {
  fetchAllRows,
  loadWholeLists,
  ROOM_LIST_MAX_ROWS,
} from "@/lib/pagedQuery";
import type { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  computeZipFilename,
  prepareZipEntries,
  type ZipFolder,
  type ZipScope,
} from "@/server/dataRoomZip";
import { isWatermarkEligibleDocument } from "@/server/watermarkPolicy";
import {
  filterRoomLinkContent,
  type RoomLinkPermissions,
} from "@/modules/public-links/server/accessDecision";
import type { RoomZipScope } from "@/modules/room-zip/types";

/**
 * What a background room ZIP holds: the room's whole folder and file lists,
 * the viewer's room rules applied per file (as the direct ZIP does), then the
 * same nested paths as the direct ZIP. Files that need a watermark become
 * PDFs, as in the direct ZIP.
 */

type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

/**
 * More rows than any room the background ZIP accepts, so a list over its
 * ceiling still loads and is refused with the "too many files" answer.
 */
const SELECTION_MAX_ROWS = ROOM_LIST_MAX_ROWS;

const LIST_FAILED_MESSAGE = "This room's files couldn't load.";

type FolderRow = {
  id: string;
  name: string | null;
  parent_folder_id: string | null;
};

type DocumentRow = {
  id: string;
  title: string | null;
  file_type: string | null;
  storage_path: string | null;
  folder_id: string | null;
  data_room_id: string | null;
  size_bytes: number | null;
};

/** One file of the archive. */
export type RoomZipSelectionEntry = {
  documentId: string;
  zipPath: string;
  /** `watermark`: burned in as a PDF; `raw`: the stored file as it is. */
  mode: "raw" | "watermark";
  /** The file version the archive is built from. */
  storagePath: string;
  /** The size the database records, if any (an estimate for the ceiling). */
  sizeBytes: number | null;
};

export type RoomZipSelection = {
  entries: RoomZipSelectionEntry[];
  /** Sum of recorded sizes; files without one count as 0 here. */
  estimatedBytes: number;
  /** The archive's file name, as the direct ZIP names it. */
  fileName: string;
};

export type RoomZipSelectionResult =
  | { ok: true; selection: RoomZipSelection }
  | { ok: false; reason: "folder_not_found" | "too_many_files" }
  | { ok: false; reason: "unavailable"; detail: string };

export const loadRoomZipSelection = async (params: {
  supabase: ServiceClient;
  workspaceId: string;
  dataRoomId: string;
  roomName: string | null;
  scope: RoomZipScope;
  folderId: string | null;
  permissions: RoomLinkPermissions;
  /** The link applies a watermark (members: false). */
  applyWatermark: boolean;
}): Promise<RoomZipSelectionResult> => {
  const { supabase, workspaceId, dataRoomId } = params;
  const lists = await loadWholeLists(
    Promise.all([
      fetchAllRows<FolderRow>(
        (from, to) =>
          supabase
            .from("folders")
            .select("id, name, parent_folder_id")
            .eq("data_room_id", dataRoomId)
            .order("id", { ascending: true })
            .range(from, to),
        { maxRows: SELECTION_MAX_ROWS },
      ),
      fetchAllRows<DocumentRow>(
        (from, to) =>
          supabase
            .from("documents")
            .select(
              "id, title, file_type, storage_path, folder_id, data_room_id, size_bytes",
            )
            .eq("data_room_id", dataRoomId)
            .eq("workspace_id", workspaceId)
            .order("id", { ascending: true })
            .range(from, to),
        { maxRows: SELECTION_MAX_ROWS },
      ),
    ]),
    LIST_FAILED_MESSAGE,
  );
  if (!lists.ok) {
    if (lists.error.reason === "too_many_rows") {
      return { ok: false, reason: "too_many_files" };
    }
    return { ok: false, reason: "unavailable", detail: lists.error.reason };
  }

  const [roomFolders, roomDocuments] = lists.lists;
  const filtered = filterRoomLinkContent({
    permissions: params.permissions,
    folders: roomFolders,
    documents: roomDocuments,
  });

  if (
    params.scope === "folder" &&
    (!params.folderId ||
      !filtered.folders.some((folder) => folder.id === params.folderId))
  ) {
    return { ok: false, reason: "folder_not_found" };
  }

  const documents = filtered.documents
    .filter((d) => d.id && d.storage_path)
    .sort((a, b) => (a.title || "").localeCompare(b.title || ""));

  const watermarked = new Set(
    params.applyWatermark
      ? documents
          .filter((d) =>
            isWatermarkEligibleDocument({
              fileType: d.file_type,
              storagePath: d.storage_path,
            }),
          )
          .map((d) => d.id)
      : [],
  );

  const zipScope: ZipScope =
    params.scope === "folder" && params.folderId
      ? { kind: "folder", folderId: params.folderId }
      : { kind: "room" };
  const zipFolders: ZipFolder[] = filtered.folders.map((f) => ({
    id: f.id,
    name: f.name,
    parent_folder_id: f.parent_folder_id,
  }));
  const byId = new Map(documents.map((d) => [d.id, d]));
  const { entries } = prepareZipEntries({
    folders: zipFolders,
    documents: documents.map((d) => ({
      id: d.id,
      title: d.title,
      file_type: d.file_type,
      storage_path: d.storage_path,
      folder_id: d.folder_id,
    })),
    scope: zipScope,
    forcePdfDocumentIds: watermarked,
  });

  let estimatedBytes = 0;
  const selected: RoomZipSelectionEntry[] = [];
  for (const entry of entries) {
    const doc = byId.get(entry.document.id);
    if (!doc?.storage_path) continue;
    const sizeBytes =
      typeof doc.size_bytes === "number" &&
      Number.isSafeInteger(doc.size_bytes) &&
      doc.size_bytes >= 0
        ? doc.size_bytes
        : null;
    estimatedBytes += sizeBytes ?? 0;
    selected.push({
      documentId: doc.id,
      zipPath: entry.zipPath,
      mode: watermarked.has(doc.id) ? "watermark" : "raw",
      storagePath: doc.storage_path,
      sizeBytes,
    });
  }

  return {
    ok: true,
    selection: {
      entries: selected,
      estimatedBytes,
      fileName: computeZipFilename(params.roomName, zipScope, zipFolders),
    },
  };
};
