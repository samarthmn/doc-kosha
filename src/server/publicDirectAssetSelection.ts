import {
  CONVERTED_STORAGE_BUCKET_NAME,
  DATA_ROOM_CONVERTED_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "@/lib/constants";
import {
  isAudioExtension,
  isImageExtension,
  isPdfExtension,
  isVideoExtension,
} from "@/lib/fileTypes";
import type { LogicalBucket } from "@/server/storage/r2Keys";

export type PublicDirectAssetDocument = {
  id: string;
  storage_path: string | null;
  converted_storage_path: string | null;
  conversion_status: string | null;
  workspace_id: string | null;
  data_room_id: string | null;
  file_type: string | null;
  size_bytes: number | null;
};

type ConvertedAvailability = "available" | "missing" | "unavailable";

export type PublicDirectAsset = {
  logicalBucket: LogicalBucket;
  path: string;
  variant: "original" | "converted";
  extension: string;
  document: PublicDirectAssetDocument;
};

type ResolvePublicDirectAssetSelectionOptions = {
  document: PublicDirectAssetDocument;
  requestedVariant: "original" | "converted";
  allowConverted?: boolean;
  checkConverted: (
    logicalBucket: LogicalBucket,
    path: string,
  ) => Promise<ConvertedAvailability>;
  repairMissingConverted: (
    document: PublicDirectAssetDocument,
  ) => Promise<PublicDirectAssetDocument | null>;
};

export const resolvePublicDirectAssetSelection = async (
  options: ResolvePublicDirectAssetSelectionOptions,
): Promise<PublicDirectAsset | null> => {
  const originalAsset = (
    document: PublicDirectAssetDocument,
  ): PublicDirectAsset | null => {
    if (!document.storage_path) return null;

    return {
      logicalBucket: document.data_room_id
        ? DATA_ROOM_STORAGE_BUCKET_NAME
        : STORAGE_BUCKET_NAME,
      path: document.storage_path,
      variant: "original",
      extension: (
        document.file_type ||
        document.storage_path.split(".").pop() ||
        "bin"
      ).toLowerCase(),
      document,
    };
  };

  const convertedAsset = (
    document: PublicDirectAssetDocument,
  ): PublicDirectAsset | null => {
    if (
      document.conversion_status !== "completed" ||
      !document.converted_storage_path
    ) {
      return null;
    }

    return {
      logicalBucket: document.data_room_id
        ? DATA_ROOM_CONVERTED_BUCKET_NAME
        : CONVERTED_STORAGE_BUCKET_NAME,
      path: document.converted_storage_path,
      variant: "converted",
      extension: "pdf",
      document,
    };
  };

  if (
    options.requestedVariant !== "converted" ||
    options.allowConverted === false
  ) {
    return originalAsset(options.document);
  }

  const initialConverted = convertedAsset(options.document);
  if (!initialConverted) {
    return originalAsset(options.document);
  }

  const initialAvailability = await options.checkConverted(
    initialConverted.logicalBucket,
    initialConverted.path,
  );
  if (initialAvailability === "available") return initialConverted;
  if (initialAvailability !== "missing") {
    return originalAsset(options.document);
  }

  const repairedDocument = await options.repairMissingConverted(
    options.document,
  );
  if (!repairedDocument) return originalAsset(options.document);

  const repairedConverted = convertedAsset(repairedDocument);
  if (repairedConverted) {
    const repairedAvailability = await options.checkConverted(
      repairedConverted.logicalBucket,
      repairedConverted.path,
    );
    if (repairedAvailability === "available") return repairedConverted;
  }

  return originalAsset(repairedDocument);
};

const normalizedExtension = (value: string | null | undefined): string =>
  (value ?? "").trim().toLowerCase().replace(/^\./, "");

const storagePathExtension = (
  storagePath: string | null | undefined,
): string => {
  const fileName = (storagePath ?? "").split(/[?#]/, 1)[0]?.split("/").pop();
  const dotIndex = fileName?.lastIndexOf(".") ?? -1;
  return dotIndex >= 0
    ? normalizedExtension(fileName?.slice(dotIndex + 1))
    : "";
};

/**
 * Whether the viewer shows this original itself: a PDF, an image, a video or
 * an audio file. Office files and every other type it can only offer as a
 * download. The declared type and the stored file's extension must both say
 * so (whichever of them is known); a file with neither is not viewable.
 */
export const isViewerDisplayableOriginal = (
  document: Pick<PublicDirectAssetDocument, "file_type" | "storage_path">,
): boolean => {
  const extensions = [
    normalizedExtension(document.file_type),
    storagePathExtension(document.storage_path),
  ].filter(Boolean);
  return (
    extensions.length > 0 &&
    extensions.every(
      (extension) =>
        isPdfExtension(extension) ||
        isImageExtension(extension) ||
        isVideoExtension(extension) ||
        isAudioExtension(extension),
    )
  );
};

/**
 * A link with downloads off may release the converted PDF and the originals
 * the viewer shows itself, never another original: handing over an Office
 * file, asked for directly or reached because the converted copy is missing,
 * is a download (ruling R17).
 */
export const mayReleaseDirectAsset = (
  asset: PublicDirectAsset,
  options: { canDownload: boolean },
): boolean =>
  options.canDownload ||
  asset.variant === "converted" ||
  isViewerDisplayableOriginal(asset.document);
