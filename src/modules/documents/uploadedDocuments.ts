// What the upload queue tells the file lists. An upload can outlive the page
// it was started from, so a list hears about finished files here and not from
// the upload dialog. A scope is one data room, or null for the workspace's
// documents outside rooms.

type Listener = () => void;

const uploadedCounts = new Map<string | null, number>();
const uploadedDocumentIds = new Map<string | null, string[]>();
const listeners = new Map<string | null, Set<Listener>>();

/** Files uploaded into the scope since the app was opened. */
export const getUploadedCount = (dataRoomId: string | null): number =>
  uploadedCounts.get(dataRoomId) ?? 0;

/**
 * Counts one stored file. A list loaded at a lower count is out of date, also
 * when no page of this scope is open.
 */
export const recordUploadedDocument = (dataRoomId: string | null): void => {
  uploadedCounts.set(dataRoomId, getUploadedCount(dataRoomId) + 1);
};

const NO_IDS: readonly string[] = [];

/** The scope's new documents since the app was opened, as they finished. */
export const getUploadedDocumentIds = (
  dataRoomId: string | null,
): readonly string[] => uploadedDocumentIds.get(dataRoomId) ?? NO_IDS;

/** Remembers a new document an upload made. A replaced file is not one. */
export const recordUploadedDocumentId = (
  dataRoomId: string | null,
  documentId: string,
): void => {
  uploadedDocumentIds.set(dataRoomId, [
    ...getUploadedDocumentIds(dataRoomId),
    documentId,
  ]);
};

/** Tells the open lists of the scope that an upload has ended. */
export const announceUploadEnded = (dataRoomId: string | null): void => {
  for (const listener of [...(listeners.get(dataRoomId) ?? [])]) listener();
};

export const subscribeToUploadEnd = (
  dataRoomId: string | null,
  listener: Listener,
): (() => void) => {
  const scoped = listeners.get(dataRoomId) ?? new Set<Listener>();
  listeners.set(dataRoomId, scoped);
  scoped.add(listener);
  return () => {
    scoped.delete(listener);
  };
};
