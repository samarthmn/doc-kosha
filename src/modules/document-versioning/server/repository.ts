import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fetchAllRows, ROOM_LIST_MAX_ROWS } from "@/lib/pagedQuery";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { hasEntitlementNow } from "@/modules/billing/entitlements";
import { mapWorkspaceSubscriptionRow } from "@/modules/billing/subscriptionMapper";
import type {
  Json,
  Tables,
  TablesInsert,
  TablesUpdate,
} from "@/types/generated/supabase";
import {
  DocumentVersioningError,
  throwVersioningRepositoryError,
} from "./errors";

type FolderRow = Pick<Tables<"folders">, "id" | "parent_folder_id" | "name">;

export type DocumentWithScope = Pick<
  Tables<"documents">,
  | "id"
  | "workspace_id"
  | "data_room_id"
  | "folder_id"
  | "title"
  | "file_type"
  | "storage_path"
  | "converted_storage_path"
  | "conversion_status"
  | "size_bytes"
  | "created_at"
  | "created_by"
>;

export type DocumentVersionRow = Tables<"document_versions">;

type WorkspaceVersionSettingsRow =
  Tables<"workspace_document_version_settings">;

const normalizeName = (name: string): string => name.trim().toLowerCase();

export const getDocumentById = async (
  documentId: string,
): Promise<DocumentWithScope | null> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("documents")
    .select(
      "id,workspace_id,data_room_id,folder_id,title,file_type,storage_path,converted_storage_path,conversion_status,size_bytes,created_at,created_by",
    )
    .eq("id", documentId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return (data as DocumentWithScope | null) ?? null;
};

const getWorkspaceVersionSettings = async (
  workspaceId: string,
): Promise<WorkspaceVersionSettingsRow | null> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("workspace_document_version_settings")
    .select(
      "workspace_id,max_previous_versions,updated_by,created_at,updated_at",
    )
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (error && error.code !== "PGRST116") {
    throw new Error(error.message);
  }

  return (data as WorkspaceVersionSettingsRow | null) ?? null;
};

export const ensureWorkspaceVersionSettings = async (
  workspaceId: string,
): Promise<WorkspaceVersionSettingsRow> => {
  const existing = await getWorkspaceVersionSettings(workspaceId);
  if (existing) return existing;

  const admin = createSupabaseServiceClient();
  const payload: TablesInsert<"workspace_document_version_settings"> = {
    workspace_id: workspaceId,
    max_previous_versions: 1,
  };

  const { data, error } = await admin
    .from("workspace_document_version_settings")
    .insert(payload)
    .select(
      "workspace_id,max_previous_versions,updated_by,created_at,updated_at",
    )
    .single();

  if (error?.code === "23505") {
    const collided = await getWorkspaceVersionSettings(workspaceId);
    if (collided) return collided;
  }

  if (error || !data) {
    throw new Error(error?.message ?? "Failed to ensure version settings");
  }

  return data as WorkspaceVersionSettingsRow;
};

export const updateWorkspaceVersionSettings = async (params: {
  workspaceId: string;
  maxPreviousVersions: number;
  updatedBy: string;
}): Promise<WorkspaceVersionSettingsRow> => {
  const admin = createSupabaseServiceClient();
  const payload: TablesInsert<"workspace_document_version_settings"> = {
    workspace_id: params.workspaceId,
    max_previous_versions: params.maxPreviousVersions,
    updated_by: params.updatedBy,
  };

  const { data, error } = await admin
    .from("workspace_document_version_settings")
    .upsert(payload, { onConflict: "workspace_id" })
    .select(
      "workspace_id,max_previous_versions,updated_by,created_at,updated_at",
    )
    .single();

  if (error || !data) {
    throw new Error(error?.message ?? "Failed to update version settings");
  }

  return data as WorkspaceVersionSettingsRow;
};

export const getFoldersForScope = async (params: {
  workspaceId: string;
  dataRoomId: string | null;
}): Promise<FolderRow[]> => {
  const admin = createSupabaseServiceClient();
  return fetchAllRows<FolderRow>(
    (from, to) =>
      admin
        .from("folders")
        .select("id,parent_folder_id,name")
        .eq("workspace_id", params.workspaceId)
        .filter(
          "data_room_id",
          params.dataRoomId ? "eq" : "is",
          params.dataRoomId,
        )
        .order("id", { ascending: true })
        .range(from, to),
    { maxRows: ROOM_LIST_MAX_ROWS },
  );
};

type ConflictDocument = Pick<
  Tables<"documents">,
  "id" | "folder_id" | "title" | "updated_at"
>;

export const getDocumentsForConflicts = async (params: {
  workspaceId: string;
  dataRoomId: string | null;
}): Promise<ConflictDocument[]> => {
  const admin = createSupabaseServiceClient();
  return fetchAllRows<ConflictDocument>(
    (from, to) =>
      admin
        .from("documents")
        .select("id,folder_id,title,updated_at")
        .eq("workspace_id", params.workspaceId)
        .filter(
          "data_room_id",
          params.dataRoomId ? "eq" : "is",
          params.dataRoomId,
        )
        .order("id", { ascending: true })
        .range(from, to),
    { maxRows: ROOM_LIST_MAX_ROWS },
  );
};

export const listWorkspaceDocumentIds = async (
  workspaceId: string,
): Promise<string[]> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("documents")
    .select("id")
    .eq("workspace_id", workspaceId);

  if (error) {
    throw new Error(error.message);
  }

  return ((data as Array<Pick<Tables<"documents">, "id">> | null) ?? []).map(
    (item) => item.id,
  );
};

export const listAvailableVersionsForDocument = async (
  documentId: string,
): Promise<DocumentVersionRow[]> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("document_versions")
    .select("*")
    .eq("document_id", documentId)
    .eq("state", "available")
    .order("replaced_at", { ascending: false })
    .order("created_at", { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  return (data as DocumentVersionRow[] | null) ?? [];
};

export const insertArchivedVersion = async (
  document: DocumentWithScope,
): Promise<DocumentVersionRow> => {
  const admin = createSupabaseServiceClient();
  const payload: TablesInsert<"document_versions"> = {
    workspace_id: document.workspace_id,
    document_id: document.id,
    source_scope_data_room_id: document.data_room_id,
    source_folder_id: document.folder_id,
    title: document.title,
    file_type: document.file_type,
    storage_path: document.storage_path,
    converted_storage_path: document.converted_storage_path,
    conversion_status: document.conversion_status,
    size_bytes: document.size_bytes,
    created_by: document.created_by,
    original_created_at: document.created_at,
    state: "available",
    counts_towards_storage: false,
    is_free_included: false,
  };

  const { data, error } = await admin
    .from("document_versions")
    .insert(payload)
    .select("*")
    .single();

  if (error || !data) {
    throwVersioningRepositoryError(error, "Failed to archive document version");
  }

  return data as DocumentVersionRow;
};

// `replace_document_file_as_editor`
// (20261227100400_ai_redaction_suggestions.sql) through a narrow local schema:
// the generated types are regenerated once at integration.
type EditorReplaceDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      replace_document_file_as_editor: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_document_id: string;
          p_expected_storage_path: string;
          p_expected_title: string | null;
          p_title: string | null;
          p_file_type: string;
          p_storage_path: string;
          p_converted_storage_path: string | null;
          p_conversion_status: string;
          p_size_bytes: number;
          p_num_pages: number | null;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const editorReplaceAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    document: z.object({
      id: z.string(),
      workspace_id: z.string(),
      data_room_id: z.string().nullable(),
      folder_id: z.string().nullable(),
      title: z.string(),
      file_type: z.string(),
      storage_path: z.string(),
      converted_storage_path: z.string().nullable(),
      conversion_status: z.string(),
      size_bytes: z.number(),
      created_at: z.string(),
      created_by: z.string(),
    }),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["NOT_FOUND", "FORBIDDEN", "VERSION_CHANGED"]),
  }),
]);

/**
 * Replaces the current file while `editorUserId` may edit the document and
 * the expected file and name are still current. One transaction checks all
 * three and saves.
 */
const replaceCurrentFileAsEditor = async (params: {
  editorUserId: string;
  documentId: string;
  workspaceId: string;
  expectedStoragePath: string;
  expectedTitle?: string;
  title?: string;
  fileType: string;
  storagePath: string;
  convertedStoragePath: string | null;
  conversionStatus: string;
  sizeBytes: number;
  numPages?: number | null;
}): Promise<DocumentWithScope> => {
  const admin =
    createSupabaseServiceClient() as unknown as SupabaseClient<EditorReplaceDatabase>;
  const { data, error } = await admin.rpc("replace_document_file_as_editor", {
    p_user_id: params.editorUserId,
    p_workspace_id: params.workspaceId,
    p_document_id: params.documentId,
    p_expected_storage_path: params.expectedStoragePath,
    p_expected_title: params.expectedTitle ?? null,
    p_title: params.title ?? null,
    p_file_type: params.fileType,
    p_storage_path: params.storagePath,
    p_converted_storage_path: params.convertedStoragePath,
    p_conversion_status: params.conversionStatus,
    p_size_bytes: params.sizeBytes,
    p_num_pages: params.numPages ?? null,
  });
  if (error) {
    throwVersioningRepositoryError(error, "Failed to update current document");
  }
  const answer = editorReplaceAnswerSchema.safeParse(data);
  if (!answer.success) {
    throw new Error("Unexpected answer when the document was replaced");
  }
  if (answer.data.ok) return answer.data.document;
  switch (answer.data.code) {
    case "NOT_FOUND":
      throw new DocumentVersioningError(
        "document_not_found",
        "Document not found",
      );
    case "FORBIDDEN":
      throw new DocumentVersioningError(
        "edit_right_lost",
        "The person may not edit this document any more",
      );
    case "VERSION_CHANGED":
      throw new DocumentVersioningError(
        "version_changed",
        "The document's current file changed",
      );
  }
};

export const updateDocumentCurrentFromUpload = async (params: {
  documentId: string;
  workspaceId: string;
  /** Left out: the name, folder or room stays as it is. */
  title?: string;
  fileType: string;
  storagePath: string;
  convertedStoragePath: string | null;
  conversionStatus: string;
  sizeBytes: number;
  numPages?: number | null;
  folderId?: string | null;
  dataRoomId?: string | null;
  /**
   * When set, the update is made only while this is still the current file
   * (one conditional update); otherwise it throws `version_changed` and
   * changes nothing.
   */
  expectedStoragePath?: string;
  /** With `expectedStoragePath`: also only while this is still the name. */
  expectedTitle?: string;
  /**
   * With `expectedStoragePath`, and with neither folder nor room: the update
   * is made only while this person may edit the document; otherwise it throws
   * `edit_right_lost`.
   */
  editorUserId?: string;
}): Promise<DocumentWithScope> => {
  if (params.editorUserId !== undefined) {
    const { editorUserId, expectedStoragePath } = params;
    if (
      expectedStoragePath === undefined ||
      params.folderId !== undefined ||
      params.dataRoomId !== undefined
    ) {
      throw new Error("An editor's replacement must stay in its place");
    }
    return replaceCurrentFileAsEditor({
      ...params,
      editorUserId,
      expectedStoragePath,
    });
  }

  const admin = createSupabaseServiceClient();
  const payload: TablesUpdate<"documents"> = {
    title: params.title,
    file_type: params.fileType,
    storage_path: params.storagePath,
    converted_storage_path: params.convertedStoragePath,
    conversion_status: params.conversionStatus,
    conversion_claim_id: null,
    size_bytes: params.sizeBytes,
    num_pages: params.numPages === undefined ? undefined : params.numPages,
    folder_id: params.folderId,
    data_room_id: params.dataRoomId,
  };

  const columns =
    "id,workspace_id,data_room_id,folder_id,title,file_type,storage_path,converted_storage_path,conversion_status,size_bytes,created_at,created_by";

  if (params.expectedStoragePath !== undefined) {
    let update = admin
      .from("documents")
      .update(payload)
      .eq("id", params.documentId)
      .eq("workspace_id", params.workspaceId)
      .eq("storage_path", params.expectedStoragePath);
    if (params.expectedTitle !== undefined) {
      update = update.eq("title", params.expectedTitle);
    }
    const { data, error } = await update.select(columns).maybeSingle();
    if (error) {
      throwVersioningRepositoryError(
        error,
        "Failed to update current document",
      );
    }
    if (!data) {
      throw new DocumentVersioningError(
        "version_changed",
        "The document's current file changed",
      );
    }
    return data as DocumentWithScope;
  }

  const { data, error } = await admin
    .from("documents")
    .update(payload)
    .eq("id", params.documentId)
    .eq("workspace_id", params.workspaceId)
    .select(columns)
    .single();

  if (error || !data) {
    throwVersioningRepositoryError(error, "Failed to update current document");
  }

  return data as DocumentWithScope;
};

export const updateVersionStates = async (
  updates: Array<{
    id: string;
    isFreeIncluded: boolean;
    countsTowardsStorage: boolean;
    state: "available" | "pruned";
    prunedAt: string | null;
    prunedReason: "limit_auto" | "limit_decrease" | "manual_cleanup" | null;
  }>,
): Promise<void> => {
  if (updates.length === 0) return;
  const admin = createSupabaseServiceClient();

  for (const update of updates) {
    const payload: TablesUpdate<"document_versions"> = {
      is_free_included: update.isFreeIncluded,
      counts_towards_storage: update.countsTowardsStorage,
      state: update.state,
      pruned_at: update.prunedAt,
      pruned_reason: update.prunedReason,
    };

    // Every plan is made from the available rows it read. A row another
    // replacement pruned meanwhile (its file may be deleted already) stays
    // pruned: a plan made before that never makes it available again
    // (DK-82 F11).
    const { error } = await admin
      .from("document_versions")
      .update(payload)
      .eq("id", update.id)
      .eq("state", "available");

    if (error) {
      throwVersioningRepositoryError(error, "Failed to update version state");
    }
  }
};

export const listHistoryForDocument = async (params: {
  documentId: string;
  cursor: string | null;
  limit: number;
}): Promise<DocumentVersionRow[]> => {
  const admin = createSupabaseServiceClient();
  let query = admin
    .from("document_versions")
    .select("*")
    .eq("document_id", params.documentId)
    .order("replaced_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(params.limit + 1);

  if (params.cursor) {
    query = query.lt("replaced_at", params.cursor);
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(error.message);
  }

  return (data as DocumentVersionRow[] | null) ?? [];
};

export const getVersionById = async (
  versionId: string,
): Promise<DocumentVersionRow | null> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("document_versions")
    .select("*")
    .eq("id", versionId)
    .maybeSingle();

  if (error && error.code !== "PGRST116") {
    throw new Error(error.message);
  }

  return (data as DocumentVersionRow | null) ?? null;
};

export const cleanupExpiredPrunedMetadata = async (params: {
  workspaceId?: string;
  documentId?: string;
}): Promise<number> => {
  const admin = createSupabaseServiceClient();
  const thresholdIso = new Date(
    Date.now() - 365 * 24 * 60 * 60 * 1000,
  ).toISOString();

  let query = admin
    .from("document_versions")
    .delete()
    .eq("state", "pruned")
    .lt("pruned_at", thresholdIso);

  if (params.workspaceId) {
    query = query.eq("workspace_id", params.workspaceId);
  }
  if (params.documentId) {
    query = query.eq("document_id", params.documentId);
  }

  const { data, error } = await query.select("id");
  if (error) {
    throwVersioningRepositoryError(
      error,
      "Failed to clean up expired version metadata",
    );
  }

  return data?.length ?? 0;
};

export const getWorkspaceStorageUsedBytes = async (
  workspaceId: string,
): Promise<number> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("workspace_storage_current")
    .select("storage_used_bytes")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (error && error.code !== "PGRST116") {
    throw new Error(error.message);
  }

  return data?.storage_used_bytes ?? 0;
};

export const getWorkspacePlanId = async (
  workspaceId: string,
): Promise<string | null> => {
  const admin = createSupabaseServiceClient();
  const { data, error } = await admin
    .from("workspace_subscriptions")
    .select("*")
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  if (error && error.code !== "PGRST116") {
    throw new Error(error.message);
  }

  const subscription = mapWorkspaceSubscriptionRow(
    (data as Tables<"workspace_subscriptions"> | null) ?? null,
  );
  return hasEntitlementNow(subscription)
    ? (subscription?.planId ?? null)
    : null;
};

/** Documents updated at the same moment are ordered by id. */
const isUpdatedAfter = (a: ConflictDocument, b: ConflictDocument): boolean => {
  const difference = Date.parse(a.updated_at) - Date.parse(b.updated_at);
  return difference === 0 ? a.id > b.id : difference > 0;
};

/**
 * Sorts an upload into files whose name is taken in the folder they go to
 * and files that are new. A file is new when any folder on its path does not
 * exist yet. Each existing document is offered to one file only, so one
 * upload never replaces it twice. When several documents in a folder have the
 * name, the most recently updated one is offered.
 */
export const computeConflictMap = (params: {
  files: Array<{
    clientFileKey: string;
    relativePath: string;
    filename: string;
  }>;
  baseFolderId: string | null;
  existingFolders: FolderRow[];
  existingDocuments: ConflictDocument[];
}): {
  conflicts: Array<{
    clientFileKey: string;
    existingDocumentId: string;
    existingTitle: string;
    existingUpdatedAt: string;
    /** How many documents in the folder have this name. */
    sameNameCount: number;
    destinationFolderId: string | null;
  }>;
  nonConflicts: Array<{
    clientFileKey: string;
    /** Null for the top level and for a folder that does not exist yet. */
    destinationFolderId: string | null;
  }>;
} => {
  // Folder names are compared as the database keeps them unique: ignoring
  // case, but not spaces.
  const folderByParentAndName = new Map<string, string>();
  for (const folder of params.existingFolders) {
    const key = `${folder.parent_folder_id ?? "root"}|${folder.name.toLowerCase()}`;
    folderByParentAndName.set(key, folder.id);
  }

  /** The folder's id, null for the top level, undefined when it is missing. */
  const destinationFolderForFile = (file: {
    relativePath: string;
  }): string | null | undefined => {
    const segments = file.relativePath.split("/").filter(Boolean).slice(0, -1);

    let parentId: string | null = params.baseFolderId;
    for (const segment of segments) {
      const key = `${parentId ?? "root"}|${segment.toLowerCase()}`;
      const match = folderByParentAndName.get(key);
      if (!match) return undefined;
      parentId = match;
    }
    return parentId;
  };

  const docByFolderAndTitle = new Map<
    string,
    { latest: ConflictDocument; count: number }
  >();
  for (const doc of params.existingDocuments) {
    const key = `${doc.folder_id ?? "root"}|${normalizeName(doc.title)}`;
    const sameName = docByFolderAndTitle.get(key);
    docByFolderAndTitle.set(key, {
      latest:
        sameName && isUpdatedAfter(sameName.latest, doc)
          ? sameName.latest
          : doc,
      count: (sameName?.count ?? 0) + 1,
    });
  }

  const conflicts: Array<{
    clientFileKey: string;
    existingDocumentId: string;
    existingTitle: string;
    existingUpdatedAt: string;
    /** How many documents in the folder have this name. */
    sameNameCount: number;
    destinationFolderId: string | null;
  }> = [];
  const nonConflicts: Array<{
    clientFileKey: string;
    destinationFolderId: string | null;
  }> = [];

  for (const file of params.files) {
    const destinationFolderId = destinationFolderForFile(file);
    if (destinationFolderId === undefined) {
      nonConflicts.push({
        clientFileKey: file.clientFileKey,
        destinationFolderId: null,
      });
      continue;
    }

    const key = `${destinationFolderId ?? "root"}|${normalizeName(file.filename)}`;
    const existing = docByFolderAndTitle.get(key);

    if (existing) {
      docByFolderAndTitle.delete(key);
      conflicts.push({
        clientFileKey: file.clientFileKey,
        existingDocumentId: existing.latest.id,
        existingTitle: existing.latest.title,
        existingUpdatedAt: existing.latest.updated_at,
        sameNameCount: existing.count,
        destinationFolderId,
      });
      continue;
    }

    nonConflicts.push({
      clientFileKey: file.clientFileKey,
      destinationFolderId,
    });
  }

  return { conflicts, nonConflicts };
};
