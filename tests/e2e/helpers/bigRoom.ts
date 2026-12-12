import { randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { expect, type APIRequestContext } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { Database } from "../../../src/types/generated/supabase";
import { DATA_ROOM_STORAGE_BUCKET_NAME } from "../../../src/lib/constants";
import { getE2EEnv } from "./env";
import { getNewestMailpitMessageId, waitForOtpCode } from "./mailpit";
import { putTestObject } from "./storage";

// DK-14 (Q17): a room of 5,000 files and 1,500 folders, five times the 1,000
// rows the API returns per request. Rows get ids in index order, so the room's
// last folders and files are past row 1,000 on every list.

export const BIG_ROOM_FILE_COUNT = 5_000;
export const BIG_ROOM_FOLDER_COUNT = 1_500;

/** Top-level filler folders; every other filler folder sits in one. */
const GROUP_FOLDER_COUNT = 47;
/** Filler folders before the special chain S > F > G. */
const FILLER_FOLDER_COUNT = BIG_ROOM_FOLDER_COUNT - 3;
/** Files at the top level of the room. */
const ROOT_FILE_COUNT = 100;
/** Filler files before the special files in S, F and G. */
const FILLER_FILE_COUNT = BIG_ROOM_FILE_COUNT - 3;
const INSERT_BATCH_SIZE = 500;

/** What the room's top level holds: the groups and S, and the root files. */
export const BIG_ROOM_TOP_LEVEL = {
  folders: GROUP_FOLDER_COUNT + 1,
  files: ROOT_FILE_COUNT,
} as const;

type ServiceClient = SupabaseClient<Database>;
type FolderInsert = Database["public"]["Tables"]["folders"]["Insert"];
type DocumentInsert = Database["public"]["Tables"]["documents"]["Insert"];

export type BigRoomFolder = { id: string; name: string; index: number };
export type BigRoomFile = { id: string; title: string; index: number };

export type BigRoom = {
  roomId: string;
  /** The room's last three folders by id: S at the top, F in S, G in F. */
  folderS: BigRoomFolder;
  folderF: BigRoomFolder;
  folderG: BigRoomFolder;
  /** The room's last three files by id, one each in S, F and G. */
  fileInS: BigRoomFile;
  fileInF: BigRoomFile;
  fileInG: BigRoomFile;
  /** The room's first file, at the top level, outside S. */
  firstFile: BigRoomFile;
};

let client: ServiceClient | null = null;

const getClient = (): ServiceClient => {
  if (client) return client;
  const env = getE2EEnv();
  client = createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );
  return client;
};

/**
 * Version-4 UUIDs that sort in index order: a random prefix for the run and
 * the zero-padded index as the last group. The database orders UUIDs byte by
 * byte, so `order by id` lists them by index.
 */
const createOrderedIds = (): ((index: number) => string) => {
  const prefix = randomBytes(9).toString("hex");
  return (index) =>
    [
      prefix.slice(0, 8),
      prefix.slice(8, 12),
      `4${prefix.slice(12, 15)}`,
      `8${prefix.slice(15, 18)}`,
      String(index).padStart(12, "0"),
    ].join("-");
};

const fileTitle = (index: number): string =>
  `File ${String(index).padStart(5, "0")}.pdf`;

/** A one-page PDF that every file in the room points at. */
const createRoomPdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  page.drawText("DK-14 big room", { x: 72, y: 680, size: 28, font });
  return await pdf.save();
};

const insertInBatches = async (
  table: "folders" | "documents",
  rows: FolderInsert[] | DocumentInsert[],
): Promise<void> => {
  for (let start = 0; start < rows.length; start += INSERT_BATCH_SIZE) {
    const batch = rows.slice(start, start + INSERT_BATCH_SIZE);
    const { error } =
      table === "folders"
        ? await getClient()
            .from("folders")
            .insert(batch as FolderInsert[])
        : await getClient()
            .from("documents")
            .insert(batch as DocumentInsert[]);
    if (error) {
      throw new Error(
        `Failed to insert ${table} ${start}-${start + batch.length - 1}: ${error.message}`,
      );
    }
  }
};

/**
 * Fills an existing room with 1,500 folders and 5,000 files. Parents are
 * inserted before their children. Every file points at one stored PDF, so any
 * file opens and zips.
 */
export const seedBigRoom = async (args: {
  workspaceId: string;
  ownerId: string;
  roomId: string;
}): Promise<BigRoom> => {
  const folderId = createOrderedIds();
  const fileId = createOrderedIds();

  const pdf = await createRoomPdf();
  const storagePath = `${args.workspaceId}/big-room/${args.roomId}/room-file.pdf`;
  await putTestObject(
    { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: storagePath },
    pdf,
  );

  const folder = (
    index: number,
    name: string,
    parentIndex: number | null,
  ): FolderInsert => ({
    id: folderId(index),
    workspace_id: args.workspaceId,
    created_by: args.ownerId,
    data_room_id: args.roomId,
    name,
    parent_folder_id: parentIndex === null ? null : folderId(parentIndex),
  });

  const groups: FolderInsert[] = [];
  for (let index = 0; index < GROUP_FOLDER_COUNT; index += 1) {
    groups.push(folder(index, `Group ${String(index).padStart(2, "0")}`, null));
  }
  const subfolders: FolderInsert[] = [];
  for (
    let index = GROUP_FOLDER_COUNT;
    index < FILLER_FOLDER_COUNT;
    index += 1
  ) {
    subfolders.push(
      folder(
        index,
        `Folder ${String(index).padStart(4, "0")}`,
        (index - GROUP_FOLDER_COUNT) % GROUP_FOLDER_COUNT,
      ),
    );
  }
  const sIndex = FILLER_FOLDER_COUNT;
  const fIndex = sIndex + 1;
  const gIndex = sIndex + 2;
  await insertInBatches("folders", groups);
  await insertInBatches("folders", subfolders);
  await insertInBatches("folders", [folder(sIndex, "Folder S", null)]);
  await insertInBatches("folders", [folder(fIndex, "Folder F", sIndex)]);
  await insertInBatches("folders", [folder(gIndex, "Folder G", fIndex)]);

  const file = (index: number, folderIndex: number | null): DocumentInsert => ({
    id: fileId(index),
    workspace_id: args.workspaceId,
    created_by: args.ownerId,
    data_room_id: args.roomId,
    folder_id: folderIndex === null ? null : folderId(folderIndex),
    title: fileTitle(index),
    file_type: "pdf",
    size_bytes: pdf.byteLength,
    storage_path: storagePath,
    conversion_status: "completed",
  });

  const files: DocumentInsert[] = [];
  for (let index = 0; index < FILLER_FILE_COUNT; index += 1) {
    const subfolderCount = FILLER_FOLDER_COUNT - GROUP_FOLDER_COUNT;
    files.push(
      file(
        index,
        index < ROOT_FILE_COUNT
          ? null
          : GROUP_FOLDER_COUNT + ((index - ROOT_FILE_COUNT) % subfolderCount),
      ),
    );
  }
  files.push(file(FILLER_FILE_COUNT, sIndex));
  files.push(file(FILLER_FILE_COUNT + 1, fIndex));
  files.push(file(FILLER_FILE_COUNT + 2, gIndex));
  await insertInBatches("documents", files);

  const folderAt = (index: number, name: string): BigRoomFolder => ({
    id: folderId(index),
    name,
    index,
  });
  const fileAt = (index: number): BigRoomFile => ({
    id: fileId(index),
    title: fileTitle(index),
    index,
  });
  return {
    roomId: args.roomId,
    folderS: folderAt(sIndex, "Folder S"),
    folderF: folderAt(fIndex, "Folder F"),
    folderG: folderAt(gIndex, "Folder G"),
    fileInS: fileAt(FILLER_FILE_COUNT),
    fileInF: fileAt(FILLER_FILE_COUNT + 1),
    fileInG: fileAt(FILLER_FILE_COUNT + 2),
    firstFile: fileAt(0),
  };
};

/** The room's folder and file counts as the database holds them. */
export const countBigRoomRows = async (
  roomId: string,
): Promise<{ folders: number; files: number }> => {
  const [folders, files] = await Promise.all([
    getClient()
      .from("folders")
      .select("id", { count: "exact", head: true })
      .eq("data_room_id", roomId),
    getClient()
      .from("documents")
      .select("id", { count: "exact", head: true })
      .eq("data_room_id", roomId),
  ]);
  if (folders.error || files.error) {
    throw new Error(
      `Failed to count the room's rows: ${folders.error?.message ?? files.error?.message}`,
    );
  }
  return { folders: folders.count ?? 0, files: files.count ?? 0 };
};

/** Waits until a file's recorded views reach the analytics tables. */
export const waitForFileViews = async (documentId: string): Promise<void> => {
  await expect
    .poll(
      async () => {
        const { data, error } = await getClient()
          .from("analytics_v2_resources_daily")
          .select("total_views")
          .eq("resource_type", "document")
          .eq("document_id", documentId);
        if (error) throw new Error(`Failed to read views: ${error.message}`);
        return (data ?? []).reduce(
          (sum, row) => sum + Number(row.total_views),
          0,
        );
      },
      { message: `views of ${documentId}`, timeout: 30_000 },
    )
    .toBeGreaterThan(0);
};

/** A folder rule: the viewer may open this folder and everything in it. */
export const addFolderRule = async (args: {
  workspaceId: string;
  linkId: string;
  folderId: string;
  email: string;
  ownerId: string;
}): Promise<void> => {
  const { error } = await getClient()
    .from("link_alc_allowed_folders_emails")
    .insert({
      workspace_id: args.workspaceId,
      link_id: args.linkId,
      folder_id: args.folderId,
      email: args.email.trim().toLowerCase(),
      created_by: args.ownerId,
    });
  if (error) throw new Error(`Failed to add folder rule: ${error.message}`);
};

/** Verifies a viewer's email for a room link, as the email gate does. */
export const verifyPublicDataRoomEmail = async (args: {
  request: APIRequestContext;
  linkId: string;
  dataRoomId: string;
  email: string;
}): Promise<void> => {
  const baselineMessageId = await getNewestMailpitMessageId({
    to: args.email,
    subjectIncludes: "Verification Code",
  });
  const sinceMs = Date.now();
  const send = await args.request.post("/api/public/links/otp", {
    data: {
      action: "send",
      linkId: args.linkId,
      dataRoomId: args.dataRoomId,
      email: args.email,
    },
  });
  expect(send.status()).toBe(200);

  const code = await waitForOtpCode({
    to: args.email,
    sinceMs,
    subjectIncludes: "Verification Code",
    baselineMessageId,
  });
  const verify = await args.request.post("/api/public/links/otp", {
    data: {
      action: "verify",
      linkId: args.linkId,
      dataRoomId: args.dataRoomId,
      email: args.email,
      code,
    },
  });
  expect(verify.status()).toBe(200);
};
