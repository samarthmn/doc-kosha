import "server-only";

import type { ExtensionHookPayloads } from "@dockosha/extension-api";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ROOM_TREE_MAX_DEPTH, ROOM_TREE_MAX_FOLDERS } from "@/lib/constants";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { auditActorJson, type AuditActor } from "@/server/audit";
import type { Json } from "@/types/generated/supabase";

// Create a data room and its folder tree in one server operation (Sprint 3,
// task 11). The database side is `create_data_room_with_tree` in
// supabase/migrations/20261218100400_room_builder.sql: it checks the explicit
// actor's right to create rooms, validates the tree again and inserts the room
// and every folder in one transaction under that actor. A repeated request key
// from the same actor in the same workspace returns the first room.
//
// The limits and name rules below must stay equal to the SQL function's.

const ROOM_NAME_MAX_LENGTH = 200;
const ROOM_DESCRIPTION_MAX_LENGTH = 2000;
// Same rule as /api/folders/rename.
const FOLDER_NAME_MAX_LENGTH = 120;
const FOLDER_KEY_MAX_LENGTH = 200;
const REQUEST_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

type RoomTreeErrorCode =
  | "INVALID_INPUT"
  | "INVALID_ACTOR"
  | "INVALID_REQUEST_KEY"
  | "INVALID_ROOM"
  | "INVALID_TREE"
  | "INVALID_FOLDER_NAME"
  | "DUPLICATE_KEY"
  | "DUPLICATE_NAME"
  | "UNKNOWN_PARENT"
  | "TREE_CYCLE"
  | "TOO_DEEP"
  | "TOO_MANY_FOLDERS"
  | "FORBIDDEN"
  | "SUBSCRIPTION_INACTIVE"
  | "REQUEST_KEY_REUSED"
  | "ROOM_DELETED"
  | "SERVER_ERROR";

const STATUS_BY_CODE: Record<RoomTreeErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_ACTOR: 400,
  INVALID_REQUEST_KEY: 400,
  INVALID_ROOM: 400,
  INVALID_TREE: 400,
  INVALID_FOLDER_NAME: 400,
  DUPLICATE_KEY: 400,
  DUPLICATE_NAME: 400,
  UNKNOWN_PARENT: 400,
  TREE_CYCLE: 400,
  TOO_DEEP: 400,
  TOO_MANY_FOLDERS: 400,
  FORBIDDEN: 403,
  SUBSCRIPTION_INACTIVE: 403,
  REQUEST_KEY_REUSED: 409,
  ROOM_DELETED: 410,
  SERVER_ERROR: 500,
};

type RoomTreeError = {
  ok: false;
  status: number;
  code: RoomTreeErrorCode;
  message: string;
};

const roomTreeError = (
  code: RoomTreeErrorCode,
  message: string,
): RoomTreeError => ({
  ok: false,
  status: STATUS_BY_CODE[code],
  code,
  message,
});

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

const folderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(FOLDER_NAME_MAX_LENGTH)
  .refine(
    (value) =>
      !value.includes("\0") && !value.includes("/") && !value.includes("\\"),
    { message: "Invalid folder name" },
  );

const folderKeySchema = z.string().min(1).max(FOLDER_KEY_MAX_LENGTH);

const roomTreeFolderSchema = z.object({
  key: folderKeySchema,
  parentKey: folderKeySchema.nullish().transform((value) => value ?? null),
  name: folderNameSchema,
});

const createRoomWithTreeInputSchema = z.object({
  workspaceId: z.string().uuid(),
  requestKey: z.string().regex(REQUEST_KEY_PATTERN),
  name: z.string().trim().min(1).max(ROOM_NAME_MAX_LENGTH),
  description: z
    .string()
    .trim()
    .max(ROOM_DESCRIPTION_MAX_LENGTH)
    .nullish()
    .transform((value) => (value ? value : null)),
  folders: z.array(roomTreeFolderSchema).max(ROOM_TREE_MAX_FOLDERS).default([]),
});

type RoomTreeFolderInput = z.infer<typeof roomTreeFolderSchema>;
type CreateRoomWithTreeInput = z.infer<typeof createRoomWithTreeInputSchema>;

/**
 * Checks the tree: unique keys, every parentKey inside the request, no
 * cycles, depth at most ROOM_TREE_MAX_DEPTH (a top-level folder has depth 1)
 * and no two siblings with the same name (case-insensitive). The SQL function
 * repeats every check.
 */
const validateRoomTree = (
  folders: readonly RoomTreeFolderInput[],
): RoomTreeError | null => {
  const byKey = new Map<string, RoomTreeFolderInput>();
  for (const [index, folder] of folders.entries()) {
    if (byKey.has(folder.key)) {
      return roomTreeError(
        "DUPLICATE_KEY",
        `Folder ${index + 1} repeats the key of an earlier folder.`,
      );
    }
    byKey.set(folder.key, folder);
  }

  for (const [index, folder] of folders.entries()) {
    if (folder.parentKey === null) continue;
    if (folder.parentKey === folder.key) {
      return roomTreeError(
        "TREE_CYCLE",
        `Folder ${index + 1} is its own parent.`,
      );
    }
    if (!byKey.has(folder.parentKey)) {
      return roomTreeError(
        "UNKNOWN_PARENT",
        `Folder ${index + 1} names a parent that is not in this request.`,
      );
    }
  }

  const siblingNames = new Set<string>();
  for (const [index, folder] of folders.entries()) {
    const siblingKey = JSON.stringify([
      folder.parentKey,
      folder.name.toLowerCase(),
    ]);
    if (siblingNames.has(siblingKey)) {
      return roomTreeError(
        "DUPLICATE_NAME",
        `Folder ${index + 1} has the same name as another folder in the same place.`,
      );
    }
    siblingNames.add(siblingKey);
  }

  // Depth, with cycle detection: walk up from each folder. A walk longer than
  // the folder count can only be a cycle.
  const depthByKey = new Map<string, number>();
  for (const folder of folders) {
    const path: string[] = [];
    let current: RoomTreeFolderInput | undefined = folder;
    let base = 0;
    while (current) {
      const known = depthByKey.get(current.key);
      if (known !== undefined) {
        base = known;
        break;
      }
      path.push(current.key);
      if (path.length > folders.length) {
        return roomTreeError(
          "TREE_CYCLE",
          "Some folders are their own ancestors.",
        );
      }
      current =
        current.parentKey === null ? undefined : byKey.get(current.parentKey);
    }
    for (
      let i = path.length - 1, depth = base + 1;
      i >= 0;
      i -= 1, depth += 1
    ) {
      depthByKey.set(path[i], depth);
    }
  }
  for (const depth of depthByKey.values()) {
    if (depth > ROOM_TREE_MAX_DEPTH) {
      return roomTreeError(
        "TOO_DEEP",
        `Folders can be nested at most ${ROOM_TREE_MAX_DEPTH} levels deep.`,
      );
    }
  }
  return null;
};

/** Parses and validates a request body for `createRoomWithTree`. */
export const parseCreateRoomWithTreeInput = (
  body: unknown,
): { ok: true; input: CreateRoomWithTreeInput } | RoomTreeError => {
  if (
    body &&
    typeof body === "object" &&
    Array.isArray((body as { folders?: unknown }).folders) &&
    (body as { folders: unknown[] }).folders.length > ROOM_TREE_MAX_FOLDERS
  ) {
    return roomTreeError(
      "TOO_MANY_FOLDERS",
      `A room can be created with at most ${ROOM_TREE_MAX_FOLDERS} folders.`,
    );
  }

  const parsed = createRoomWithTreeInputSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path ?? [];
    if (
      path[0] === "folders" &&
      typeof path[1] === "number" &&
      path[2] === "name"
    ) {
      return roomTreeError(
        "INVALID_FOLDER_NAME",
        `Folder ${path[1] + 1}: a name must be 1 to ${FOLDER_NAME_MAX_LENGTH} characters, without "/" or "\\".`,
      );
    }
    if (path[0] === "folders") {
      return roomTreeError("INVALID_TREE", "The folder list is not valid.");
    }
    if (path[0] === "requestKey") {
      return roomTreeError(
        "INVALID_REQUEST_KEY",
        'The request key must be 1 to 200 letters, digits, ".", "_", ":" or "-".',
      );
    }
    if (path[0] === "name" || path[0] === "description") {
      return roomTreeError(
        "INVALID_ROOM",
        `The room name must be 1 to ${ROOM_NAME_MAX_LENGTH} characters and the description at most ${ROOM_DESCRIPTION_MAX_LENGTH}.`,
      );
    }
    return roomTreeError("INVALID_INPUT", "Invalid input");
  }

  const treeError = validateRoomTree(parsed.data.folders);
  if (treeError) return treeError;
  return { ok: true, input: parsed.data };
};

// ---------------------------------------------------------------------------
// Database call
// ---------------------------------------------------------------------------

/**
 * The function from `20261218100400_room_builder.sql`. The generated database
 * types are regenerated once at integration, so this module calls it through
 * this narrow local schema and validates the answer.
 */
type RoomBuilderDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      create_data_room_with_tree: {
        Args: {
          p_workspace_id: string;
          p_actor: Json;
          p_request_key: string;
          p_name: string;
          p_description: string | null;
          p_folders: Json;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const roomBuilderClient = (): SupabaseClient<RoomBuilderDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<RoomBuilderDatabase>;

const createdRoomSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
  is_disabled: z.boolean(),
});

const createdFolderSchema = z.object({
  key: z.string(),
  parentKey: z.string().nullable(),
  id: z.string(),
  parent_folder_id: z.string().nullable(),
  name: z.string(),
  created_at: z.string(),
});

const rpcAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    replayed: z.boolean(),
    room: createdRoomSchema,
    folders: z.array(createdFolderSchema),
  }),
  z.object({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
  }),
]);

type CreatedRoom = z.infer<typeof createdRoomSchema>;
type CreatedRoomFolder = z.infer<typeof createdFolderSchema>;

type RoomCreatedEvent = {
  point: "dataRoom.created";
  payload: ExtensionHookPayloads["dataRoom.created"];
};

type CreateRoomWithTreeSuccess = {
  ok: true;
  /** True when the request key was used before: the first room is returned. */
  replayed: boolean;
  room: CreatedRoom;
  folders: CreatedRoomFolder[];
  /** The creation event; null on a replay, whose event was the first one. */
  event: RoomCreatedEvent | null;
};

type CreateRoomWithTreeResult = CreateRoomWithTreeSuccess | RoomTreeError;

type RoomTreeMemberActor = AuditActor & {
  type: "member";
  userId: string;
};

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.keys(STATUS_BY_CODE));

const isKnownCode = (code: string): code is RoomTreeErrorCode =>
  KNOWN_CODES.has(code);

/**
 * Creates the room and its folders for `actor` in one transaction. The actor
 * is checked in the database (workspace owner, or a member whose
 * data_rooms_access_all is editor, in a workspace with an active
 * entitlement). Never throws: a database failure is a SERVER_ERROR and leaves
 * nothing behind.
 */
export const createRoomWithTree = async (
  input: CreateRoomWithTreeInput,
  actor: RoomTreeMemberActor,
): Promise<CreateRoomWithTreeResult> => {
  try {
    const { data, error } = await roomBuilderClient().rpc(
      "create_data_room_with_tree",
      {
        p_workspace_id: input.workspaceId,
        p_actor: auditActorJson(actor),
        p_request_key: input.requestKey,
        p_name: input.name,
        p_description: input.description,
        p_folders: input.folders.map((folder) => ({
          key: folder.key,
          parentKey: folder.parentKey,
          name: folder.name,
        })),
      },
    );
    if (error) {
      console.error("[data-rooms/create] create_data_room_with_tree failed", {
        workspaceId: input.workspaceId,
        code: error.code,
        message: error.message,
      });
      return roomTreeError("SERVER_ERROR", "Unable to create data room");
    }

    const answer = rpcAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[data-rooms/create] unexpected answer", {
        workspaceId: input.workspaceId,
        issues: answer.error.issues,
      });
      return roomTreeError("SERVER_ERROR", "Unable to create data room");
    }

    if (!answer.data.ok) {
      const code = isKnownCode(answer.data.code)
        ? answer.data.code
        : "SERVER_ERROR";
      return roomTreeError(code, answer.data.message);
    }

    const { room, folders, replayed } = answer.data;
    return {
      ok: true,
      replayed,
      room,
      folders,
      event: replayed
        ? null
        : {
            point: "dataRoom.created",
            payload: {
              workspaceId: room.workspace_id,
              dataRoomId: room.id,
              actor: { type: "member", userId: actor.userId },
            },
          },
    };
  } catch (error) {
    console.error("[data-rooms/create] unexpected error", {
      workspaceId: input.workspaceId,
      error,
    });
    return roomTreeError("SERVER_ERROR", "Unable to create data room");
  }
};
