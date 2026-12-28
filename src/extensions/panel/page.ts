import type { ExtensionPlace } from "@dockosha/extension-api";

/**
 * What an address of the app says about the panel. `files`: a list of files,
 * or another page of a data room. `document`: an open document, on any tab.
 * `rooms`: the list of data rooms, which has no place of its own. `addon`:
 * the add-on's own screens. `none`: every other page.
 */
type PageKind = "files" | "document" | "rooms" | "addon" | "none";

export type AppPage = {
  kind: PageKind;
  /** The same for all addresses of one place; null for a page without one. */
  key: string | null;
  dataRoomId: string | null;
  documentId: string | null;
};

const withoutPlace = (kind: PageKind): AppPage => ({
  kind,
  key: null,
  dataRoomId: null,
  documentId: null,
});

export const NO_PAGE = withoutPlace("none");
const ROOMS_PAGE = withoutPlace("rooms");
const ADDON_PAGE = withoutPlace("addon");

const makeKey = (
  dataRoomId: string | null,
  folderId: string | null,
  documentId: string | null,
): string =>
  [
    dataRoomId ?? "library",
    documentId ? `document:${documentId}` : `folder:${folderId ?? ""}`,
  ].join("/");

/** The key of a place as a page published it; see `AppPage.key`. */
export const placeKey = ({
  dataRoom,
  folder,
  document,
}: Omit<ExtensionPlace, "reached">): string =>
  makeKey(dataRoom?.id ?? null, folder?.id ?? null, document?.id ?? null);

const decode = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export const readPage = (pathname: string): AppPage => {
  const segments = pathname.split("/").filter(Boolean).map(decode);
  if (segments[0] === "x") return ADDON_PAGE;
  let dataRoomId: string | null = null;
  let rest = segments;
  if (segments[0] === "data-rooms") {
    if (segments.length === 1) return ROOMS_PAGE;
    dataRoomId = segments[1];
    rest = segments.slice(2);
    if (rest[0] !== "documents") rest = ["documents"];
  }
  if (rest[0] !== "documents") return NO_PAGE;
  const [, section, id] = rest;
  // Redacting by hand needs the whole width.
  if (section === "redaction") return NO_PAGE;
  if (section === "view" && id) {
    return {
      kind: "document",
      key: makeKey(dataRoomId, null, id),
      dataRoomId,
      documentId: id,
    };
  }
  // The address of a folder names its parents first.
  const last = rest.length > 1 ? rest[rest.length - 1] : "root";
  return {
    kind: "files",
    key: makeKey(dataRoomId, last === "root" ? null : last, null),
    dataRoomId,
    documentId: null,
  };
};

/** Whether an open panel stands on this page. */
export const takesPanel = ({ kind }: AppPage): boolean =>
  kind === "files" || kind === "document" || kind === "rooms";
