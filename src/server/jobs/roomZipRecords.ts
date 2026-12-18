import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Json } from "@/types/generated/supabase";

/**
 * The `room_zip_jobs` table from `20261218100700_room_zip_jobs.sql`: one
 * archive record per `room.zip` job. The generated database types are
 * regenerated once at integration, so this module reads and writes the table
 * through a narrow local schema and validates every row it reads.
 */

export type RoomZipRecordStatus = "preparing" | "ready" | "failed" | "expired";

type RoomZipRow = {
  job_id: string;
  workspace_id: string;
  data_room_id: string;
  scope: "room" | "folder";
  folder_id: string | null;
  requester_kind: "member" | "link";
  requester_user_id: string | null;
  link_id: string | null;
  viewer_key: string | null;
  viewer_email: string | null;
  link_password_stamp: string | null;
  viewer_email_key: string | null;
  access_fingerprint: string | null;
  run_id: string;
  status: RoomZipRecordStatus;
  storage_key: string | null;
  archive_name: string | null;
  size_bytes: number | null;
  file_count: number | null;
  total_files: number | null;
  writer_state: Json | null;
  state_version: number;
  ready_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
};

type RoomZipInsert = Omit<
  RoomZipRow,
  "created_at" | "updated_at" | "state_version" | "writer_state"
> & {
  updated_at?: string;
  state_version?: number;
  writer_state?: Json | null;
};

type RoomZipDatabase = {
  public: {
    Tables: {
      room_zip_jobs: {
        Row: RoomZipRow;
        Insert: RoomZipInsert;
        Update: Partial<RoomZipRow>;
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: Record<string, never>;
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const recordsClient = (): SupabaseClient<RoomZipDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<RoomZipDatabase>;

const idSchema = z.string().min(1).max(64);

const rowSchema = z.object({
  job_id: idSchema,
  workspace_id: idSchema,
  data_room_id: idSchema,
  scope: z.enum(["room", "folder"]),
  folder_id: idSchema.nullable(),
  requester_kind: z.enum(["member", "link"]),
  requester_user_id: idSchema.nullable(),
  link_id: idSchema.nullable(),
  viewer_key: z.string().nullable(),
  viewer_email: z.string().nullable(),
  link_password_stamp: z.string().nullable(),
  viewer_email_key: z.string().nullable(),
  access_fingerprint: z.string().nullable(),
  run_id: idSchema,
  status: z.enum(["preparing", "ready", "failed", "expired"]),
  storage_key: z.string().nullable(),
  archive_name: z.string().nullable(),
  size_bytes: z.coerce.number().nullable(),
  file_count: z.number().int().nullable(),
  total_files: z.number().int().nullable(),
  writer_state: z.unknown().nullable(),
  state_version: z.number().int(),
  ready_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type RoomZipRecord = z.infer<typeof rowSchema>;

const COLUMNS =
  "job_id, workspace_id, data_room_id, scope, folder_id, requester_kind, requester_user_id, link_id, viewer_key, viewer_email, link_password_stamp, viewer_email_key, access_fingerprint, run_id, status, storage_key, archive_name, size_bytes, file_count, total_files, writer_state, state_version, ready_at, expires_at, created_at, updated_at";

const parseRow = (row: unknown): RoomZipRecord | null => {
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) {
    console.error("[room-zip] archive record has an unexpected shape", {
      issues: parsed.error.issues.map((issue) => issue.path.join(".")),
    });
    return null;
  }
  return parsed.data;
};

export const getRoomZipRecord = async (
  jobId: string,
): Promise<RoomZipRecord | null> => {
  const { data } = await recordsClient()
    .from("room_zip_jobs")
    .select(COLUMNS)
    .eq("job_id", jobId)
    .maybeSingle()
    .throwOnError();
  return data ? parseRow(data) : null;
};

/**
 * Who asked, as the archive record stores it. A link viewer is the browser
 * (`viewerKey`) and the verified email it asked with (`viewerEmailKey`).
 */
export type RoomZipRecordRequester =
  | { kind: "member"; userId: string }
  | {
      kind: "link";
      linkId: string;
      viewerKey: string;
      viewerEmailKey: string;
    };

/**
 * The requester's latest archive for this room that is still being prepared
 * or ready, or null.
 */
export const findLatestRoomZipRecord = async (params: {
  requester: RoomZipRecordRequester;
  dataRoomId: string;
}): Promise<RoomZipRecord | null> => {
  let query = recordsClient()
    .from("room_zip_jobs")
    .select(COLUMNS)
    .eq("data_room_id", params.dataRoomId)
    .in("status", ["preparing", "ready"]);
  query =
    params.requester.kind === "member"
      ? query
          .eq("requester_kind", "member")
          .eq("requester_user_id", params.requester.userId)
      : query
          .eq("requester_kind", "link")
          .eq("link_id", params.requester.linkId)
          .eq("viewer_key", params.requester.viewerKey)
          .eq("viewer_email_key", params.requester.viewerEmailKey);
  const { data } = await query
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle()
    .throwOnError();
  return data ? parseRow(data) : null;
};

/**
 * Writes the record for a new run of a job (a new job, a retry or a new ZIP
 * after the last one expired). The writer state of an earlier run is kept so
 * the next step can remove that run's leftovers.
 */
export const startRoomZipRecordRun = async (input: {
  jobId: string;
  workspaceId: string;
  dataRoomId: string;
  scope: "room" | "folder";
  folderId: string | null;
  requester: RoomZipRecordRequester;
  viewerEmail: string | null;
  linkPasswordStamp: string | null;
  runId: string;
  totalFiles: number;
}): Promise<void> => {
  const isLink = input.requester.kind === "link";
  await recordsClient()
    .from("room_zip_jobs")
    .upsert(
      {
        job_id: input.jobId,
        workspace_id: input.workspaceId,
        data_room_id: input.dataRoomId,
        scope: input.scope,
        folder_id: input.scope === "folder" ? input.folderId : null,
        requester_kind: input.requester.kind,
        requester_user_id:
          input.requester.kind === "member" ? input.requester.userId : null,
        link_id:
          input.requester.kind === "link" ? input.requester.linkId : null,
        viewer_key:
          input.requester.kind === "link" ? input.requester.viewerKey : null,
        viewer_email: isLink ? input.viewerEmail : null,
        link_password_stamp: isLink ? input.linkPasswordStamp : null,
        viewer_email_key:
          input.requester.kind === "link"
            ? input.requester.viewerEmailKey
            : null,
        access_fingerprint: null,
        run_id: input.runId,
        status: "preparing",
        storage_key: null,
        archive_name: null,
        size_bytes: null,
        file_count: null,
        total_files: input.totalFiles,
        ready_at: null,
        expires_at: null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "job_id" },
    )
    .throwOnError();
};

/**
 * Saves the writer state of a run, only if nobody saved since `version` was
 * read. Returns false when another worker got there first or the run changed.
 * The first save also stores the access fingerprint of the listed files.
 */
export const saveRoomZipWriterState = async (params: {
  jobId: string;
  runId: string;
  version: number;
  writerState: Json;
  totalFiles?: number;
  accessFingerprint?: string;
}): Promise<boolean> => {
  const { data } = await recordsClient()
    .from("room_zip_jobs")
    .update({
      writer_state: params.writerState,
      state_version: params.version + 1,
      ...(params.totalFiles === undefined
        ? {}
        : { total_files: params.totalFiles }),
      ...(params.accessFingerprint === undefined
        ? {}
        : { access_fingerprint: params.accessFingerprint }),
      updated_at: new Date().toISOString(),
    })
    .eq("job_id", params.jobId)
    .eq("run_id", params.runId)
    .eq("state_version", params.version)
    .eq("status", "preparing")
    .select("job_id")
    .throwOnError();
  return Array.isArray(data) && data.length === 1;
};

/**
 * The archive is complete. Clears what only the steps needed (the viewer's
 * email, the password stamp and the writer state). Keeps, until the archive
 * expires, the two digests the file route checks before handing it out: the
 * viewer's email key and the access fingerprint.
 */
export const markRoomZipReady = async (params: {
  jobId: string;
  runId: string;
  version: number;
  storageKey: string;
  archiveName: string;
  sizeBytes: number;
  fileCount: number;
  readyAt: Date;
  expiresAt: Date;
}): Promise<boolean> => {
  const { data } = await recordsClient()
    .from("room_zip_jobs")
    .update({
      status: "ready",
      storage_key: params.storageKey,
      archive_name: params.archiveName,
      size_bytes: params.sizeBytes,
      file_count: params.fileCount,
      total_files: params.fileCount,
      ready_at: params.readyAt.toISOString(),
      expires_at: params.expiresAt.toISOString(),
      viewer_email: null,
      link_password_stamp: null,
      writer_state: null,
      state_version: params.version + 1,
      updated_at: new Date().toISOString(),
    })
    .eq("job_id", params.jobId)
    .eq("run_id", params.runId)
    .eq("state_version", params.version)
    .eq("status", "preparing")
    .select("job_id")
    .throwOnError();
  return Array.isArray(data) && data.length === 1;
};

/** The run failed: nothing of it is kept. */
export const markRoomZipFailed = async (params: {
  jobId: string;
  runId: string;
}): Promise<void> => {
  await recordsClient()
    .from("room_zip_jobs")
    .update({
      status: "failed",
      storage_key: null,
      viewer_email: null,
      link_password_stamp: null,
      viewer_email_key: null,
      access_fingerprint: null,
      writer_state: null,
      expires_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq("job_id", params.jobId)
    .eq("run_id", params.runId)
    .in("status", ["preparing", "ready"])
    .throwOnError();
};

/** The run's archive was deleted after its retention time. */
export const markRoomZipExpired = async (params: {
  jobId: string;
  runId: string;
}): Promise<void> => {
  await recordsClient()
    .from("room_zip_jobs")
    .update({
      status: "expired",
      storage_key: null,
      viewer_email: null,
      link_password_stamp: null,
      viewer_email_key: null,
      access_fingerprint: null,
      writer_state: null,
      updated_at: new Date().toISOString(),
    })
    .eq("job_id", params.jobId)
    .eq("run_id", params.runId)
    .eq("status", "ready")
    .throwOnError();
};
