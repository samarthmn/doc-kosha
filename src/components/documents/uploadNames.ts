import { UPLOAD_NAME_CHECK_MAX_FILES } from "@/lib/constants";

// Names in one upload, before anything is stored: every file gets a name no
// other file of the upload has in its folder, and files whose name is already
// used in the destination are reported for review.

const MAX_FILE_NAME_LENGTH = 255;

export type UploadConflict = {
  /** The file's path in the upload (`uploadPathOf`). */
  clientFileKey: string;
  existingDocumentId: string;
  existingTitle: string;
  existingUpdatedAt: string;
  /** How many documents in the destination folder have this name. */
  sameNameCount: number;
  destinationFolderId: string | null;
};

export type ConflictAction = "replace" | "keep";

/** Finds the files whose name is used in the folder they go to, by index. */
type CheckNames = (files: File[]) => Promise<Map<number, UploadConflict>>;

/** The file's path inside the upload: its folders, if any, and its name. */
export const uploadPathOf = (file: File): string =>
  file.webkitRelativePath || file.name;

const folderPathOf = (file: File): string =>
  uploadPathOf(file).split("/").filter(Boolean).slice(0, -1).join("/");

const nameKey = (folderPath: string, name: string): string =>
  `${folderPath.toLowerCase()}/${name.trim().toLowerCase()}`;

/** `report.pdf` as `report (1).pdf`. */
const numberedName = (name: string, number: number): string => {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const suffix = ` (${number})${dot > 0 ? name.slice(dot) : ""}`;
  return `${base.slice(0, MAX_FILE_NAME_LENGTH - suffix.length)}${suffix}`;
};

const renameFile = (file: File, name: string): File => {
  const renamed = new File([file], name, {
    type: file.type,
    lastModified: file.lastModified,
  });
  const folderPath = folderPathOf(file);
  if (folderPath) {
    Object.defineProperty(renamed, "webkitRelativePath", {
      value: `${folderPath}/${name}`,
    });
  }
  return renamed;
};

/**
 * Settles the names of one upload. The first file with a name keeps it; each
 * further file with that name in the same folder gets a number that is free
 * both in the upload and in the destination, so it never replaces anything.
 */
export const settleUploadNames = async (
  files: File[],
  checkNames: CheckNames,
): Promise<{
  files: File[];
  conflicts: UploadConflict[];
  /** The new names of files that got a number. */
  numberedNames: string[];
}> => {
  const settled = [...files];
  const taken = new Set<string>();
  const lastNumber = new Map<number, number>();
  files.forEach((file, index) => {
    const key = nameKey(folderPathOf(file), file.name);
    if (taken.has(key)) lastNumber.set(index, 0);
    else taken.add(key);
  });

  const takeNextNumber = (index: number): void => {
    const file = files[index]!;
    let number = lastNumber.get(index) ?? 0;
    let name: string;
    let key: string;
    do {
      number += 1;
      name = numberedName(file.name, number);
      key = nameKey(folderPathOf(file), name);
    } while (taken.has(key));
    taken.add(key);
    lastNumber.set(index, number);
    settled[index] = renameFile(file, name);
  };

  const numbered = [...lastNumber.keys()];
  numbered.forEach(takeNextNumber);

  const found = await checkNames(settled);
  let used = numbered.filter((index) => found.has(index));
  while (used.length > 0) {
    used.forEach(takeNextNumber);
    const checked = used;
    const again = await checkNames(checked.map((index) => settled[index]!));
    used = checked.filter((_, position) => again.has(position));
  }

  return {
    files: settled,
    conflicts: [...found]
      .filter(([index]) => !lastNumber.has(index))
      .map(([, conflict]) => conflict),
    numberedNames: numbered.map((index) => settled[index]!.name),
  };
};

/**
 * Asks the server which of the files have a name that is already used in
 * the folder they go to. A large upload is asked about in parts. Throws with
 * the server's message when a part fails, so nothing is uploaded unchecked.
 */
export const requestUploadConflicts = async (params: {
  workspaceId: string;
  dataRoomId: string | null;
  baseFolderId: string | null;
  files: File[];
}): Promise<Map<number, UploadConflict>> => {
  const conflicts = new Map<number, UploadConflict>();
  for (
    let start = 0;
    start < params.files.length;
    start += UPLOAD_NAME_CHECK_MAX_FILES
  ) {
    const part = params.files.slice(start, start + UPLOAD_NAME_CHECK_MAX_FILES);
    const response = await fetch("/api/documents/versioning/conflicts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        workspaceId: params.workspaceId,
        dataRoomId: params.dataRoomId,
        baseFolderId: params.baseFolderId,
        files: part.map((file, index) => ({
          clientFileKey: String(start + index),
          relativePath: uploadPathOf(file),
          filename: file.name,
        })),
      }),
    });
    const payload = (await response.json().catch(() => null)) as {
      conflicts?: UploadConflict[];
      error?: string;
    } | null;
    if (!response.ok || !payload?.conflicts) {
      throw new UploadNameCheckError(
        payload?.error ?? "Failed to review duplicate filenames",
      );
    }
    for (const conflict of payload.conflicts) {
      const index = Number(conflict.clientFileKey);
      const file = params.files[index];
      if (!file) continue;
      conflicts.set(index, { ...conflict, clientFileKey: uploadPathOf(file) });
    }
  }
  return conflicts;
};

/** The duplicate check was refused; the message is for the person. */
export class UploadNameCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadNameCheckError";
  }
}

/**
 * The choice a review row starts with. When several existing files have the
 * name, the person picks Replace themselves.
 */
export const defaultConflictAction = (
  conflict: Pick<UploadConflict, "sameNameCount">,
): ConflictAction => (conflict.sameNameCount > 1 ? "keep" : "replace");

/** Which existing file a review row is about. */
export const describeExistingFileVersion = (
  conflict: Pick<UploadConflict, "existingUpdatedAt" | "sameNameCount">,
): string => {
  const updated = `Updated ${new Date(conflict.existingUpdatedAt).toLocaleString()}`;
  return conflict.sameNameCount > 1
    ? `${updated}. This is the most recently updated of ${conflict.sameNameCount} files with this name.`
    : updated;
};

/** Where a folder is, for example `My Documents / Contracts / 2026`. */
export const describeFolderLocation = (
  folderId: string | null,
  folders: ReadonlyArray<{
    id: string;
    name: string;
    parent_folder_id: string | null;
  }>,
  rootLabel: string,
): string => {
  const names: string[] = [];
  const seen = new Set<string>();
  let nextId = folderId;
  while (nextId && !seen.has(nextId)) {
    seen.add(nextId);
    const folder = folders.find((candidate) => candidate.id === nextId);
    if (!folder) break;
    names.unshift(folder.name);
    nextId = folder.parent_folder_id;
  }
  return [rootLabel, ...names].join(" / ");
};
