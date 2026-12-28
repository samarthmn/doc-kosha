import { PLAN_LIMITS } from "@/modules/billing/plans";
import type { PlanId } from "@/modules/billing/types";
import { deleteObject, type LogicalBucket } from "@/server/storage";
import { isStoredPathInWorkspace } from "@/server/storage/storagePaths";
import { DocumentVersioningError, runVersioningPreMutation } from "./errors";
import {
  cleanupExpiredPrunedMetadata,
  computeConflictMap,
  ensureWorkspaceVersionSettings,
  getDocumentById,
  getDocumentsForConflicts,
  getFoldersForScope,
  getVersionById,
  getWorkspacePlanId,
  getWorkspaceStorageUsedBytes,
  insertArchivedVersion,
  listAvailableVersionsForDocument,
  listHistoryForDocument,
  type DocumentWithScope,
  type DocumentVersionRow,
  updateDocumentCurrentFromUpload,
  updateVersionStates,
  updateWorkspaceVersionSettings,
} from "./repository";
import {
  createVersionRetentionPlan,
  getDocumentStorageObjectKeys,
  mapConvertedBucket,
  mapOriginalBucket,
  toStorageObjectKey,
} from "./retention";

export {
  createVersionRetentionPlan,
  getProtectedStorageObjectKeysForDocument,
  rebalanceVersionRows,
} from "./retention";

const DEFAULT_HISTORY_LIMIT = 20;

const resolvePlanLimit = (planId: string | null): number | null => {
  const resolvedPlan = (planId ?? "free") as PlanId;
  return (PLAN_LIMITS[resolvedPlan] ?? PLAN_LIMITS.free).maxStorageBytes;
};

export const resolveEffectivePreviousVersionLimit = (
  planId: string | null,
  configuredPreviousVersions: number,
): number => {
  const resolvedPlan = (planId ?? "free") as PlanId;
  const planLimit = (PLAN_LIMITS[resolvedPlan] ?? PLAN_LIMITS.free)
    .maxPreviousVersions;
  return typeof planLimit === "number" ? planLimit : configuredPreviousVersions;
};

/** What the workspace's plan means for a file that is replaced now. */
export const getWorkspaceVersionPolicy = async (
  workspaceId: string,
): Promise<{ workspaceIsFree: boolean; keepsPreviousVersion: boolean }> => {
  const planId = await getWorkspacePlanId(workspaceId);
  return {
    workspaceIsFree: (planId ?? "free") === "free",
    // One is the lowest number a workspace can configure.
    keepsPreviousVersion: resolveEffectivePreviousVersionLimit(planId, 1) > 0,
  };
};

export const throwVersionHistoryUpgradeRequired = (): never => {
  const err = new Error("Version history requires a paid plan");
  err.name = "PLAN_UPGRADE_REQUIRED";
  throw err;
};

/** Deletes a stored file only when its path lies inside the row's workspace. */
const deleteWorkspaceObject = async (params: {
  workspaceId: string;
  logicalBucket: LogicalBucket;
  path: string;
}): Promise<void> => {
  if (!isStoredPathInWorkspace(params.path, params.workspaceId)) {
    console.warn("[versioning] Kept a stored file outside its workspace", {
      workspaceId: params.workspaceId,
      logicalBucket: params.logicalBucket,
    });
    return;
  }

  await deleteObject({
    logicalBucket: params.logicalBucket,
    path: params.path,
  });
};

export const deletePrunedVersionBlobs = async (
  versions: DocumentVersionRow[],
  protectedStorageObjectKeys: Set<string> = new Set(),
): Promise<void> => {
  for (const version of versions) {
    const versionStorageKeys = getDocumentStorageObjectKeys(version);
    const [originalStorageKey] = versionStorageKeys;

    const isDataRoom = Boolean(version.source_scope_data_room_id);
    const originalBucket = mapOriginalBucket(isDataRoom);
    const convertedBucket = mapConvertedBucket(isDataRoom);

    if (!protectedStorageObjectKeys.has(originalStorageKey)) {
      await deleteWorkspaceObject({
        workspaceId: version.workspace_id,
        logicalBucket: originalBucket,
        path: version.storage_path,
      });
    }

    if (version.converted_storage_path) {
      const convertedStorageKey = toStorageObjectKey(
        convertedBucket,
        version.converted_storage_path,
      );

      if (!protectedStorageObjectKeys.has(convertedStorageKey)) {
        await deleteWorkspaceObject({
          workspaceId: version.workspace_id,
          logicalBucket: convertedBucket,
          path: version.converted_storage_path,
        });
      }
    }
  }
};

const deleteUnprotectedCurrentDocumentBlobs = async (
  document: Pick<
    DocumentWithScope,
    "workspace_id" | "data_room_id" | "storage_path" | "converted_storage_path"
  >,
  protectedStorageObjectKeys: Set<string>,
): Promise<void> => {
  const isDataRoom = Boolean(document.data_room_id);
  const originalBucket = mapOriginalBucket(isDataRoom);
  const convertedBucket = mapConvertedBucket(isDataRoom);
  const originalStorageKey = toStorageObjectKey(
    originalBucket,
    document.storage_path,
  );

  if (!protectedStorageObjectKeys.has(originalStorageKey)) {
    await deleteWorkspaceObject({
      workspaceId: document.workspace_id,
      logicalBucket: originalBucket,
      path: document.storage_path,
    });
  }

  if (document.converted_storage_path) {
    const convertedStorageKey = toStorageObjectKey(
      convertedBucket,
      document.converted_storage_path,
    );
    if (!protectedStorageObjectKeys.has(convertedStorageKey)) {
      await deleteWorkspaceObject({
        workspaceId: document.workspace_id,
        logicalBucket: convertedBucket,
        path: document.converted_storage_path,
      });
    }
  }
};

const computePostReplaceStorageDelta = (params: {
  currentDocumentSize: number;
  newSize: number;
  previousVersions: DocumentVersionRow[];
  maxPreviousVersions: number;
}): number => {
  const beforeBillablePrevious = params.previousVersions
    .filter(
      (version) =>
        version.state === "available" && version.counts_towards_storage,
    )
    .reduce((total, version) => total + (version.size_bytes ?? 0), 0);

  const afterCandidates = [
    params.currentDocumentSize,
    ...params.previousVersions
      .filter((version) => version.state === "available")
      .sort((a, b) =>
        a.replaced_at === b.replaced_at
          ? b.id.localeCompare(a.id)
          : b.replaced_at.localeCompare(a.replaced_at),
      )
      .map((version) => version.size_bytes ?? 0),
  ];

  const kept = afterCandidates.slice(0, params.maxPreviousVersions);
  const afterBillablePrevious = kept
    .slice(1)
    .reduce((total, size) => total + size, 0);

  return (
    params.newSize -
    params.currentDocumentSize +
    (afterBillablePrevious - beforeBillablePrevious)
  );
};

export const getConflictResolution = async (params: {
  workspaceId: string;
  dataRoomId: string | null;
  baseFolderId: string | null;
  files: Array<{
    clientFileKey: string;
    relativePath: string;
    filename: string;
  }>;
}) => {
  await cleanupExpiredPrunedMetadata({ workspaceId: params.workspaceId });

  const [existingFolders, existingDocuments] = await Promise.all([
    getFoldersForScope({
      workspaceId: params.workspaceId,
      dataRoomId: params.dataRoomId,
    }),
    getDocumentsForConflicts({
      workspaceId: params.workspaceId,
      dataRoomId: params.dataRoomId,
    }),
  ]);

  return computeConflictMap({
    files: params.files,
    baseFolderId: params.baseFolderId,
    existingFolders,
    existingDocuments,
  });
};

/** Leaves the folder and room alone, and an unchanged name too. */
const nameInPlace = (currentTitle: string, title: string) =>
  title === currentTitle ? {} : { title, expectedTitle: currentTitle };

export const replaceWithVersioning = async (params: {
  workspaceId: string;
  documentId: string;
  uploaded: {
    storagePath: string;
    convertedStoragePath: string | null;
    conversionStatus: string;
    sizeBytes: number;
    numPages?: number | null;
    title: string;
    fileType: string;
    folderId: string | null;
    dataRoomId: string | null;
  };
  /**
   * The current file the caller worked on. When set, the replacement is made
   * only while it is still current, in the same update that replaces it;
   * otherwise it throws `version_changed` and saves nothing.
   */
  expectedStoragePath?: string;
  /**
   * With `expectedStoragePath` and `nameFromCurrent`: the person who saves.
   * The update that replaces the file also checks, in its transaction, that
   * they may edit the document; otherwise it throws `edit_right_lost` and
   * saves nothing.
   */
  editorUserId?: string;
  /**
   * Set when the new file is made from the current one (a redaction): the
   * document stays where it is, and its name is this function of the name it
   * has when the file is saved. `uploaded.title` and `folderId` are not used.
   */
  nameFromCurrent?: (currentTitle: string) => string;
}) => {
  await runVersioningPreMutation(() =>
    cleanupExpiredPrunedMetadata({
      workspaceId: params.workspaceId,
      documentId: params.documentId,
    }),
  );

  const document = await getDocumentById(params.documentId);
  if (!document || document.workspace_id !== params.workspaceId) {
    throw new DocumentVersioningError(
      "document_not_found",
      "Document not found",
    );
  }
  const expectedStoragePath = params.expectedStoragePath;
  if (
    expectedStoragePath !== undefined &&
    document.storage_path !== expectedStoragePath
  ) {
    throw new DocumentVersioningError(
      "version_changed",
      "The document's current file changed",
    );
  }

  const dataRoomMismatch =
    (document.data_room_id ?? null) !== (params.uploaded.dataRoomId ?? null);
  if (dataRoomMismatch) {
    throw new DocumentVersioningError(
      "document_scope_mismatch",
      "Document scope mismatch",
    );
  }
  // A replacement never moves a document: the new file must have been
  // uploaded to the folder the document is in now. A file made from the
  // current one stays with its document and names no folder.
  if (
    !params.nameFromCurrent &&
    (document.folder_id ?? null) !== (params.uploaded.folderId ?? null)
  ) {
    throw new DocumentVersioningError(
      "document_moved",
      "The document is not in the destination folder",
    );
  }

  const settings =
    (await ensureWorkspaceVersionSettings(params.workspaceId)) ??
    (await updateWorkspaceVersionSettings({
      workspaceId: params.workspaceId,
      maxPreviousVersions: 1,
      updatedBy: document.created_by,
    }));

  const existingVersions = await listAvailableVersionsForDocument(document.id);
  const planId = await getWorkspacePlanId(params.workspaceId);
  const uploadFileType = params.uploaded.fileType.trim().toLowerCase();
  const allowedExtensions = (
    PLAN_LIMITS[(planId ?? "free") as PlanId] ?? PLAN_LIMITS.free
  ).allowedDocumentExtensions;
  if (allowedExtensions && !allowedExtensions.includes(uploadFileType)) {
    const err = new Error(
      "Free workspaces support PDF uploads only. Upgrade to upload and convert other file types.",
    );
    err.name = "FREE_PLAN_PDF_ONLY";
    throw err;
  }

  const effectiveMaxPreviousVersions = resolveEffectivePreviousVersionLimit(
    planId,
    settings.max_previous_versions,
  );

  const storageUsedBytes = await getWorkspaceStorageUsedBytes(
    params.workspaceId,
  );
  const maxStorageBytes = resolvePlanLimit(planId);

  const projectedDelta = computePostReplaceStorageDelta({
    currentDocumentSize: document.size_bytes,
    newSize: params.uploaded.sizeBytes,
    previousVersions: existingVersions,
    maxPreviousVersions: effectiveMaxPreviousVersions,
  });

  if (
    maxStorageBytes !== null &&
    storageUsedBytes + projectedDelta > maxStorageBytes
  ) {
    const err = new Error("Storage quota exceeded for replacement");
    err.name = "STORAGE_QUOTA_EXCEEDED";
    throw err;
  }

  const placement = params.nameFromCurrent
    ? nameInPlace(document.title, params.nameFromCurrent(document.title))
    : {
        title: params.uploaded.title,
        folderId: params.uploaded.folderId,
        dataRoomId: params.uploaded.dataRoomId,
      };

  if (effectiveMaxPreviousVersions === 0) {
    const updatedDocument = await runVersioningPreMutation(() =>
      updateDocumentCurrentFromUpload({
        documentId: document.id,
        workspaceId: document.workspace_id,
        ...placement,
        fileType: params.uploaded.fileType,
        storagePath: params.uploaded.storagePath,
        convertedStoragePath: params.uploaded.convertedStoragePath,
        conversionStatus: params.uploaded.conversionStatus,
        sizeBytes: params.uploaded.sizeBytes,
        numPages: params.uploaded.numPages,
        expectedStoragePath,
        editorUserId: params.editorUserId,
      }),
    );

    const retentionPlan = createVersionRetentionPlan({
      versions: existingVersions,
      maxPreviousVersions: 0,
      pruneReason: "limit_auto",
      currentDocument: updatedDocument,
    });

    await updateVersionStates(retentionPlan.toUpdate);
    await deletePrunedVersionBlobs(
      retentionPlan.pruned,
      retentionPlan.protectedStorageObjectKeys,
    );
    await deleteUnprotectedCurrentDocumentBlobs(
      document,
      retentionPlan.protectedStorageObjectKeys,
    );

    return {
      document: updatedDocument,
      /** The current file before the replacement (item 18's hooks). */
      previousStoragePath: document.storage_path,
      createdVersionId: null,
      pruned: {
        count: retentionPlan.pruned.length,
        ids: retentionPlan.pruned.map((item) => item.id),
      },
    };
  }

  const replaceCurrent = () =>
    runVersioningPreMutation(() =>
      updateDocumentCurrentFromUpload({
        documentId: document.id,
        workspaceId: document.workspace_id,
        ...placement,
        fileType: params.uploaded.fileType,
        storagePath: params.uploaded.storagePath,
        convertedStoragePath: params.uploaded.convertedStoragePath,
        conversionStatus: params.uploaded.conversionStatus,
        sizeBytes: params.uploaded.sizeBytes,
        numPages: params.uploaded.numPages,
        expectedStoragePath,
        editorUserId: params.editorUserId,
      }),
    );

  let createdVersion: Awaited<ReturnType<typeof insertArchivedVersion>> | null;
  let updatedDocument: Awaited<
    ReturnType<typeof updateDocumentCurrentFromUpload>
  >;
  if (expectedStoragePath !== undefined) {
    // Guarded replace (DK-82 F5): the conditional update decides first which
    // of two replacements of the same file wins, and only the winner
    // archives the previous file. The loser throws `version_changed` before
    // it archives anything, so it can neither remove an archive nor make the
    // winner's retention prune the previous version in favour of a copy
    // that is then removed. The archive is made from the file the update
    // replaced: the conditional update proved it was still current.
    updatedDocument = await replaceCurrent();
    try {
      createdVersion = await runVersioningPreMutation(() =>
        insertArchivedVersion(document),
      );
    } catch (archiveError) {
      // The new file is saved and current; the previous one is not in the
      // history. Its stored file is kept (nothing deletes it).
      console.error("[versioning] previous version not archived", {
        documentId: document.id,
        storagePath: document.storage_path,
        error: archiveError,
      });
      createdVersion = null;
    }
  } else {
    createdVersion = await runVersioningPreMutation(() =>
      insertArchivedVersion(document),
    );
    updatedDocument = await replaceCurrent();
  }

  const currentVersions = await listAvailableVersionsForDocument(document.id);
  const retentionPlan = createVersionRetentionPlan({
    versions: currentVersions,
    maxPreviousVersions: effectiveMaxPreviousVersions,
    pruneReason: "limit_auto",
    currentDocument: updatedDocument,
  });

  await updateVersionStates(retentionPlan.toUpdate);
  await deletePrunedVersionBlobs(
    retentionPlan.pruned,
    retentionPlan.protectedStorageObjectKeys,
  );

  return {
    document: updatedDocument,
    /** The current file before the replacement (item 18's hooks). */
    previousStoragePath: document.storage_path,
    createdVersionId: createdVersion?.id ?? null,
    pruned: {
      count: retentionPlan.pruned.length,
      ids: retentionPlan.pruned.map((item) => item.id),
    },
  };
};

export const getVersionHistory = async (params: {
  documentId: string;
  cursor: string | null;
  limit?: number;
}) => {
  await cleanupExpiredPrunedMetadata({ documentId: params.documentId });
  const pageSize = params.limit ?? DEFAULT_HISTORY_LIMIT;
  const rows = await listHistoryForDocument({
    documentId: params.documentId,
    cursor: params.cursor,
    limit: pageSize,
  });

  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const nextCursor = hasMore
    ? (page[page.length - 1]?.replaced_at ?? null)
    : null;

  return {
    items: page,
    nextCursor,
  };
};

export const restoreVersionToCurrent = async (params: {
  workspaceId: string;
  documentId: string;
  versionId: string;
}) => {
  await cleanupExpiredPrunedMetadata({
    workspaceId: params.workspaceId,
    documentId: params.documentId,
  });

  const document = await getDocumentById(params.documentId);
  if (!document || document.workspace_id !== params.workspaceId) {
    throw new DocumentVersioningError(
      "document_not_found",
      "Document not found",
    );
  }

  const targetVersion = await getVersionById(params.versionId);
  if (!targetVersion || targetVersion.document_id !== params.documentId) {
    throw new DocumentVersioningError("version_not_found", "Version not found");
  }
  const versionPaths = [
    targetVersion.storage_path,
    targetVersion.converted_storage_path,
  ].filter((path): path is string => Boolean(path));
  if (
    targetVersion.workspace_id !== params.workspaceId ||
    !versionPaths.every((path) =>
      isStoredPathInWorkspace(path, params.workspaceId),
    )
  ) {
    throw new DocumentVersioningError("version_not_found", "Version not found");
  }
  if (targetVersion.state !== "available") {
    throw new DocumentVersioningError(
      "version_pruned",
      "Version is pruned and cannot be restored",
    );
  }

  const settings = await ensureWorkspaceVersionSettings(params.workspaceId);
  const effectiveMaxPreviousVersions = resolveEffectivePreviousVersionLimit(
    await getWorkspacePlanId(params.workspaceId),
    settings.max_previous_versions,
  );
  if (effectiveMaxPreviousVersions === 0) {
    throwVersionHistoryUpgradeRequired();
  }

  await insertArchivedVersion(document);

  const updatedDocument = await updateDocumentCurrentFromUpload({
    documentId: document.id,
    workspaceId: document.workspace_id,
    title: targetVersion.title,
    fileType: targetVersion.file_type,
    storagePath: targetVersion.storage_path,
    convertedStoragePath: targetVersion.converted_storage_path,
    conversionStatus: targetVersion.conversion_status,
    sizeBytes: targetVersion.size_bytes,
    numPages: null,
    folderId: targetVersion.source_folder_id,
    dataRoomId: targetVersion.source_scope_data_room_id,
  });

  const currentVersions = await listAvailableVersionsForDocument(document.id);
  const retentionPlan = createVersionRetentionPlan({
    versions: currentVersions,
    maxPreviousVersions: effectiveMaxPreviousVersions,
    pruneReason: "limit_auto",
    currentDocument: updatedDocument,
  });

  await updateVersionStates(retentionPlan.toUpdate);
  await deletePrunedVersionBlobs(
    retentionPlan.pruned,
    retentionPlan.protectedStorageObjectKeys,
  );

  return {
    document: updatedDocument,
    /** The current file before the restore (item 18's hooks). */
    previousStoragePath: document.storage_path,
    pruned: {
      count: retentionPlan.pruned.length,
      ids: retentionPlan.pruned.map((item) => item.id),
    },
  };
};
