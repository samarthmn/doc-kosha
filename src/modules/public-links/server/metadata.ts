import type { Metadata } from "next";
import { cache } from "react";
import { getPublicMessages } from "@/modules/public-links/i18n";
import { getEffectivePublicLanguageForLink } from "@/modules/public-links/server/settings";
import {
  normalizePublicLanguage,
  type PublicLanguage,
} from "@/modules/public-links/types";

type PublicLinkLanguageLookup = {
  linkId: string;
  documentId?: string;
  dataRoomId?: string;
};

/**
 * Which link row decides a page's language. A file opened inside a room is
 * shown through the room's link, whose `document_id` is empty, so the lookup
 * names the room instead of the file.
 */
export const getPublicLinkLanguageLookup = (
  params: PublicLinkLanguageLookup,
): PublicLinkLanguageLookup =>
  params.dataRoomId
    ? { linkId: params.linkId, dataRoomId: params.dataRoomId }
    : { linkId: params.linkId, documentId: params.documentId };

// Keyed by plain values so `generateMetadata` and the page share one query.
const getCachedLinkLanguage = cache(
  (
    linkId: string,
    documentId: string | undefined,
    dataRoomId: string | undefined,
  ): Promise<PublicLanguage> =>
    getEffectivePublicLanguageForLink({ linkId, documentId, dataRoomId }),
);

export const getPublicLinkLanguageForMetadata = async (
  params: PublicLinkLanguageLookup,
): Promise<PublicLanguage> => {
  return getCachedLinkLanguage(
    params.linkId,
    params.documentId,
    params.dataRoomId,
  );
};

export const buildPublicMetadata = (params: {
  kind: "document" | "data_room" | "secure_link";
  language?: string;
  canonical: string;
}): Metadata => {
  const messages = getPublicMessages(normalizePublicLanguage(params.language));

  const metadataByKind = {
    document: {
      title: messages.metadata.documentViewerTitle,
      description: messages.metadata.documentViewerDescription,
    },
    data_room: {
      title: messages.metadata.dataRoomViewerTitle,
      description: messages.metadata.dataRoomViewerDescription,
    },
    secure_link: {
      title: messages.metadata.secureViewerLinkTitle,
      description: messages.metadata.secureViewerLinkDescription,
    },
  } as const;

  const selected = metadataByKind[params.kind];

  return {
    title: selected.title,
    description: selected.description,
    robots: { index: false, follow: false, nocache: true },
    alternates: { canonical: params.canonical },
    other: {
      google: "notranslate",
    },
  };
};
