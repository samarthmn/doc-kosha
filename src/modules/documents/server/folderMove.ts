import {
  type IncompleteListError,
  type LIST_INCOMPLETE_CODE,
  loadWholeLists,
} from "@/lib/pagedQuery";

/** One folder of the moved folder's scope: its workspace, in or out of a room. */
export type ScopeFolder = {
  id: string;
  name: string;
  parent_folder_id: string | null;
};

/** The error a move answers with when the scope's folders did not all load. */
export const FOLDER_LIST_INCOMPLETE_MESSAGE =
  "The folder list couldn't load in full, so the folder wasn't moved. Try again.";

export type FolderMoveDecision =
  | { ok: true }
  | { ok: false; status: 400 | 409; body: { error: string } }
  | {
      ok: false;
      status: 500 | 503;
      body: { error: string; code: typeof LIST_INCOMPLETE_CODE };
      /** For the server log; never sent to the client. */
      error: IncompleteListError;
    };

/** The folder and every folder below it. */
const subtreeOf = (
  folders: readonly ScopeFolder[],
  rootId: string,
): Set<string> => {
  const childrenByParent = new Map<string, string[]>();
  for (const folder of folders) {
    if (!folder.parent_folder_id) continue;
    const children = childrenByParent.get(folder.parent_folder_id) ?? [];
    children.push(folder.id);
    childrenByParent.set(folder.parent_folder_id, children);
  }
  const subtree = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (subtree.has(current)) continue;
    subtree.add(current);
    stack.push(...(childrenByParent.get(current) ?? []));
  }
  return subtree;
};

const normalizeName = (name: string | null | undefined): string =>
  (name ?? "").trim().toLowerCase();

/**
 * Whether a folder may move under `destinationParentId` (null for the top
 * level), judged on the whole folder list of its scope: never into itself or
 * a folder below it, and never next to a folder of the same name (ignoring
 * case and surrounding spaces). A list that could not load in full refuses
 * the move, since part of a list can hide the folder that makes it unsafe.
 */
export const decideFolderMove = async (input: {
  folderId: string;
  folderName: string;
  destinationParentId: string | null;
  /** The scope's whole folder list, as `fetchAllRows` loads it. */
  scopeFolders: PromiseLike<ScopeFolder[]>;
}): Promise<FolderMoveDecision> => {
  const loaded = await loadWholeLists(
    input.scopeFolders,
    FOLDER_LIST_INCOMPLETE_MESSAGE,
  );
  if (!loaded.ok) {
    return {
      ok: false,
      status: loaded.failure.status,
      body: loaded.failure.body,
      error: loaded.error,
    };
  }
  const folders = loaded.lists;

  if (
    input.destinationParentId &&
    subtreeOf(folders, input.folderId).has(input.destinationParentId)
  ) {
    return {
      ok: false,
      status: 400,
      body: { error: "Cannot move a folder into itself." },
    };
  }

  const name = normalizeName(input.folderName);
  const nameTaken = folders.some(
    (folder) =>
      folder.id !== input.folderId &&
      (folder.parent_folder_id ?? null) === input.destinationParentId &&
      normalizeName(folder.name) === name,
  );
  if (nameTaken) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "A folder with this name already exists in this location.",
      },
    };
  }

  return { ok: true };
};
