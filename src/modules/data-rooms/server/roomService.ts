import "server-only";

import type {
  ExtensionCreatedRoomFolder,
  ExtensionDataRoom,
  ExtensionHookPayloads,
  ExtensionRoomCreateInput,
  ExtensionRoomTreeEntry,
  ExtensionRoomUpdateInput,
  ServicePage,
  ServicePageRequest,
} from "@dockosha/extension-api";
import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import { parseCreateRoomWithTreeInput } from "@/modules/data-rooms/server/createRoomWithTree";
import {
  callerAuditActor,
  callerAuditActorJson,
  callerHasPermission,
  parseServiceCaller,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  decodeServiceCursor,
  servicePageRequestSchema,
  toIsoTimestamp,
  toServicePage,
} from "@/server/servicePaging";

// Data rooms for an explicit caller (Pre-AI, items 9 and 10; item 1's gap A).
//
// Every function takes a `ServiceCaller` (src/server/serviceCaller.ts) and
// answers a service result; none throws for an expected refusal. The
// caller's user is checked on every call with item 1's helpers
// (`callerHasPermission`, the `user_*` SQL functions). A room the user
// cannot read answers NOT_FOUND exactly like a missing one, so an id from
// another room or workspace reveals nothing. Key and grant scopes are the
// add-on's to check before it calls; nothing here widens them.
//
// The SQL side is supabase/migrations/20261222100250_room_document_services.sql.
// The shapes are those of `ExtensionRoomsService` in
// packages/extension-api/src/index.ts, so the host can lend these functions
// to the add-on as they are.

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ROOM_NAME_MAX_LENGTH = 200;
const ROOM_DESCRIPTION_MAX_LENGTH = 2000;

const ROOM_LIST_CURSOR = "rooms";
const ROOM_TREE_CURSOR = "room_tree";

const idSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

// The functions of 20261222100250_room_document_services.sql are newer than
// the generated database types, so they are called through this narrow shape
// and every answer is validated.
type RoomServiceFunction =
  | "service_list_data_rooms"
  | "service_list_data_room_tree"
  | "create_data_room_with_tree_for_caller"
  | "update_data_room_for_caller";

type RoomServiceClient = {
  rpc: (
    fn: RoomServiceFunction,
    args: Record<string, unknown>,
  ) => PromiseLike<{
    data: unknown;
    error: { code?: string; message?: string } | null;
  }>;
};

const roomServiceClient = (): RoomServiceClient =>
  createSupabaseServiceClient() as unknown as RoomServiceClient;

const roomRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  is_disabled: z.boolean(),
  created_by: z.string(),
  created_at: z.string(),
});

type RoomRow = z.infer<typeof roomRowSchema>;

const toExtensionRoom = (row: RoomRow): ExtensionDataRoom => ({
  id: row.id,
  workspaceId: row.workspace_id,
  name: row.name,
  description: row.description,
  isDisabled: row.is_disabled,
  createdBy: row.created_by,
  createdAt: toIsoTimestamp(row.created_at),
});

const logFailure = (
  operation: string,
  caller: ServiceCaller,
  details: Record<string, unknown>,
): void => {
  console.error(`[room-service] ${operation} failed`, {
    workspaceId: caller.workspaceId,
    ...details,
  });
};

const pageInput = (
  input: unknown,
): ServiceResult<{ limit: number; cursor: string | null }> => {
  const parsed = servicePageRequestSchema.safeParse(input ?? {});
  if (!parsed.success) {
    return serviceInvalidInput(
      "limit must be a whole number from 1 to 200, and cursor the nextCursor of a previous page.",
    );
  }
  return serviceOk(parsed.data);
};

const invalidCursor = (): ServiceFailure<"INVALID_INPUT"> =>
  serviceInvalidInput("The cursor is not valid for this list.");

/**
 * Reads a room of the caller's workspace that the caller's user may read.
 * Null for a missing room and for one the user may not read.
 */
const readableRoom = async (
  caller: ServiceCaller,
  dataRoomId: string,
): Promise<ServiceResult<{ room: RoomRow }>> => {
  const allowed = await callerHasPermission(caller, {
    kind: "data_room.read",
    roomId: dataRoomId,
  });
  if (!allowed) return serviceNotFound();

  const supabase = createSupabaseServiceClient();
  const { data, error } = await supabase
    .from("data_rooms")
    .select(
      "id,workspace_id,name,description,is_disabled,created_by,created_at",
    )
    .eq("id", dataRoomId)
    .eq("workspace_id", caller.workspaceId)
    .maybeSingle();
  if (error) {
    logFailure("room read", caller, { dataRoomId, error });
    return serviceServerError();
  }
  if (!data) return serviceNotFound();
  const row = roomRowSchema.safeParse(data);
  if (!row.success) {
    logFailure("room read", caller, { dataRoomId, issues: row.error.issues });
    return serviceServerError();
  }
  return serviceOk({ room: row.data });
};

// ---------------------------------------------------------------------------
// listRooms
// ---------------------------------------------------------------------------

/**
 * The rooms of the caller's workspace that the caller's user may read,
 * ordered by `(createdAt, id)`. Disabled rooms are listed with
 * `isDisabled: true`.
 */
export const listRooms = async (
  caller: ServiceCaller,
  input: ServicePageRequest = {},
): Promise<ServiceResult<{ page: ServicePage<ExtensionDataRoom> }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const paging = pageInput(input);
  if (!paging.ok) return paging;
  const scope = who.workspaceId;
  const after = paging.cursor
    ? decodeServiceCursor(ROOM_LIST_CURSOR, scope, paging.cursor)
    : null;
  if (paging.cursor && !after) return invalidCursor();

  try {
    const { data, error } = await roomServiceClient().rpc(
      "service_list_data_rooms",
      {
        p_user_id: who.userId,
        p_workspace_id: who.workspaceId,
        p_after_created_at: after?.at ?? null,
        p_after_id: after?.id ?? null,
        p_limit: paging.limit + 1,
      },
    );
    if (error) {
      logFailure("room list", who, {
        code: error.code,
        message: error.message,
      });
      return serviceServerError();
    }
    const rows = z.array(roomRowSchema).safeParse(data ?? []);
    if (!rows.success) {
      logFailure("room list", who, { issues: rows.error.issues });
      return serviceServerError();
    }
    return serviceOk({
      page: toServicePage(rows.data, paging.limit, {
        kind: ROOM_LIST_CURSOR,
        scope,
        position: (row) => ({ at: row.created_at, id: row.id }),
        item: toExtensionRoom,
      }),
    });
  } catch (error) {
    logFailure("room list", who, { error });
    return serviceServerError();
  }
};

// ---------------------------------------------------------------------------
// getRoom
// ---------------------------------------------------------------------------

const roomIdInputSchema = z.object({ dataRoomId: idSchema });

/** One room the caller's user may read; NOT_FOUND otherwise. */
export const getRoom = async (
  caller: ServiceCaller,
  input: { dataRoomId: string },
): Promise<ServiceResult<{ room: ExtensionDataRoom }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const parsed = roomIdInputSchema.safeParse(input);
  // A malformed id cannot name a room: same answer as a missing one.
  if (!parsed.success) return serviceNotFound();

  try {
    const found = await readableRoom(who, parsed.data.dataRoomId);
    if (!found.ok) return found;
    return serviceOk({ room: toExtensionRoom(found.room) });
  } catch (error) {
    logFailure("room get", who, { error });
    return serviceServerError();
  }
};

// ---------------------------------------------------------------------------
// createRoom
// ---------------------------------------------------------------------------

// Codes of create_data_room_with_tree and its caller wrapper, with the
// statuses /api/data-rooms/create answers for them.
const CREATE_STATUS_BY_CODE: Record<string, number> = {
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
};

const createdFolderSchema = z.object({
  key: z.string(),
  parentKey: z.string().nullable(),
  id: z.string(),
  parent_folder_id: z.string().nullable(),
  name: z.string(),
  created_at: z.string(),
});

const createAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    replayed: z.boolean(),
    room: roomRowSchema,
    folders: z.array(createdFolderSchema),
  }),
  z.object({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
  }),
]);

/** The hook to run after a first creation; the host runs it, never this service. */
export type RoomCreatedHookEvent = {
  point: "dataRoom.created";
  payload: ExtensionHookPayloads["dataRoom.created"];
};

export type CreateRoomPayload = {
  /** True when `requestKey` returned an earlier room. */
  replayed: boolean;
  room: ExtensionDataRoom;
  folders: ExtensionCreatedRoomFolder[];
  /** Null on a replay: the first call's event was the creation. */
  event: RoomCreatedHookEvent | null;
};

/**
 * Creates a room and its folder tree in one transaction through the room
 * builder (`create_data_room_with_tree`, via
 * `create_data_room_with_tree_for_caller`). The caller's user must be allowed
 * to create rooms (`data_room.create`); it is the room's `created_by` and the
 * member the builder checks. The audit rows name the caller's actor (a key
 * or grant when there is one).
 *
 * `requestKey` is the builder's request key: the same key from the same actor
 * returns the first room and the same folder ids (`replayed: true`); the same
 * key with a different room or tree answers 409 `REQUEST_KEY_REUSED`. An
 * invalid tree is refused before anything is written and leaves no room or
 * folder.
 */
export const createRoom = async (
  caller: ServiceCaller,
  input: ExtensionRoomCreateInput,
): Promise<ServiceResult<CreateRoomPayload>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const body =
    input && typeof input === "object"
      ? (input as unknown as Record<string, unknown>)
      : {};
  const parsed = parseCreateRoomWithTreeInput({
    workspaceId: who.workspaceId,
    requestKey: body.requestKey,
    name: body.name,
    description: body.description,
    folders: body.folders,
  });
  if (!parsed.ok) {
    return serviceFailure(parsed.status, parsed.code, parsed.message);
  }

  try {
    const allowed = await callerHasPermission(who, {
      kind: "data_room.create",
    });
    if (!allowed) {
      return serviceForbidden(
        "You cannot create data rooms in this workspace.",
      );
    }

    const { data, error } = await roomServiceClient().rpc(
      "create_data_room_with_tree_for_caller",
      {
        p_workspace_id: who.workspaceId,
        p_user_id: who.userId,
        p_actor: callerAuditActorJson(who),
        p_request_key: parsed.input.requestKey,
        p_name: parsed.input.name,
        p_description: parsed.input.description,
        p_folders: parsed.input.folders.map((folder) => ({
          key: folder.key,
          parentKey: folder.parentKey,
          name: folder.name,
        })),
      },
    );
    if (error) {
      logFailure("room create", who, {
        code: error.code,
        message: error.message,
      });
      return serviceServerError("Unable to create data room");
    }

    const answer = createAnswerSchema.safeParse(data);
    if (!answer.success) {
      logFailure("room create", who, { issues: answer.error.issues });
      return serviceServerError("Unable to create data room");
    }
    if (!answer.data.ok) {
      const status = CREATE_STATUS_BY_CODE[answer.data.code];
      if (status === undefined) {
        logFailure("room create", who, { code: answer.data.code });
        return serviceServerError("Unable to create data room");
      }
      return serviceFailure(status, answer.data.code, answer.data.message);
    }

    const { room, folders, replayed } = answer.data;
    return serviceOk({
      replayed,
      room: toExtensionRoom(room),
      folders: folders.map((folder): ExtensionCreatedRoomFolder => ({
        key: folder.key,
        parentKey: folder.parentKey,
        folder: {
          id: folder.id,
          workspaceId: room.workspace_id,
          dataRoomId: room.id,
          parentFolderId: folder.parent_folder_id,
          name: folder.name,
          // The builder creates every folder of a request as the room's
          // creating user.
          createdBy: room.created_by,
          createdAt: toIsoTimestamp(folder.created_at),
        },
      })),
      event: replayed
        ? null
        : {
            point: "dataRoom.created",
            payload: {
              workspaceId: room.workspace_id,
              dataRoomId: room.id,
              actor: callerAuditActor(who),
            },
          },
    });
  } catch (error) {
    logFailure("room create", who, { error });
    return serviceServerError("Unable to create data room");
  }
};

// ---------------------------------------------------------------------------
// updateRoom
// ---------------------------------------------------------------------------

const updateInputSchema = z
  .object({
    dataRoomId: idSchema,
    name: z.string().trim().min(1).max(ROOM_NAME_MAX_LENGTH).optional(),
    description: z
      .string()
      .trim()
      .max(ROOM_DESCRIPTION_MAX_LENGTH)
      .nullable()
      .optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    { message: "Nothing to change", path: ["name"] },
  );

const updateAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    changed: z.boolean(),
    room: roomRowSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
  }),
]);

/**
 * Changes a room's name and/or description (an empty description clears
 * it). Needs `data_room.edit`; a room the user cannot read is NOT_FOUND, one
 * it can read but not edit is FORBIDDEN. The change and its audit row
 * (`data_room.updated`, naming the caller's actor) are written in one
 * transaction; a call that changes nothing writes nothing.
 */
export const updateRoom = async (
  caller: ServiceCaller,
  input: ExtensionRoomUpdateInput,
): Promise<ServiceResult<{ room: ExtensionDataRoom }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const roomId = roomIdInputSchema.safeParse(input);
  if (!roomId.success) return serviceNotFound();

  const parsed = updateInputSchema.safeParse(input);
  if (!parsed.success) {
    return serviceInvalidInput(
      `Give a name of 1 to ${ROOM_NAME_MAX_LENGTH} characters, a description of at most ${ROOM_DESCRIPTION_MAX_LENGTH} characters, or both.`,
    );
  }
  const { dataRoomId, name, description } = parsed.data;

  try {
    const readable = await callerHasPermission(who, {
      kind: "data_room.read",
      roomId: dataRoomId,
    });
    if (!readable) return serviceNotFound();

    const { data, error } = await roomServiceClient().rpc(
      "update_data_room_for_caller",
      {
        p_workspace_id: who.workspaceId,
        p_data_room_id: dataRoomId,
        p_user_id: who.userId,
        p_actor: callerAuditActorJson(who),
        p_set_name: name !== undefined,
        p_name: name ?? null,
        p_set_description: description !== undefined,
        p_description: description ?? null,
      },
    );
    if (error) {
      logFailure("room update", who, {
        dataRoomId,
        code: error.code,
        message: error.message,
      });
      return serviceServerError("Unable to update data room");
    }

    const answer = updateAnswerSchema.safeParse(data);
    if (!answer.success) {
      logFailure("room update", who, {
        dataRoomId,
        issues: answer.error.issues,
      });
      return serviceServerError("Unable to update data room");
    }
    if (!answer.data.ok) {
      switch (answer.data.code) {
        case "NOT_FOUND":
          return serviceNotFound();
        case "FORBIDDEN":
          return serviceForbidden(answer.data.message);
        case "INVALID_ROOM":
          return serviceFailure(400, "INVALID_ROOM", answer.data.message);
        case "INVALID_ACTOR":
          return serviceFailure(400, "INVALID_CALLER", answer.data.message);
        default:
          logFailure("room update", who, {
            dataRoomId,
            code: answer.data.code,
          });
          return serviceServerError("Unable to update data room");
      }
    }
    return serviceOk({ room: toExtensionRoom(answer.data.room) });
  } catch (error) {
    logFailure("room update", who, { dataRoomId, error });
    return serviceServerError("Unable to update data room");
  }
};

// ---------------------------------------------------------------------------
// getRoomTree
// ---------------------------------------------------------------------------

const treeRowSchema = z.object({
  kind: z.enum(["folder", "document"]),
  id: z.string(),
  parent_id: z.string().nullable(),
  name: z.string(),
  file_type: z.string().nullable(),
  size_bytes: z.number().nullable(),
  created_at: z.string(),
});

type TreeRow = z.infer<typeof treeRowSchema>;

const toTreeEntry = (row: TreeRow): ExtensionRoomTreeEntry =>
  row.kind === "folder"
    ? {
        kind: "folder",
        id: row.id,
        parentFolderId: row.parent_id,
        name: row.name,
        createdAt: toIsoTimestamp(row.created_at),
      }
    : {
        kind: "document",
        id: row.id,
        folderId: row.parent_id,
        title: row.name,
        fileType: row.file_type ?? "",
        sizeBytes: row.size_bytes ?? 0,
        createdAt: toIsoTimestamp(row.created_at),
      };

/**
 * A room's folders and documents together, ordered by `(createdAt, id)`
 * (folders made in one request share a time, so the id breaks the tie). A
 * child can come before its parent; read to the last page to have the whole
 * tree. Needs `data_room.read`; NOT_FOUND otherwise.
 */
export const getRoomTree = async (
  caller: ServiceCaller,
  input: { dataRoomId: string } & ServicePageRequest,
): Promise<ServiceResult<{ page: ServicePage<ExtensionRoomTreeEntry> }>> => {
  const parsedCaller = parseServiceCaller(caller);
  if (!parsedCaller.ok) return parsedCaller;
  const who = parsedCaller.caller;

  const roomId = roomIdInputSchema.safeParse(input);
  if (!roomId.success) return serviceNotFound();
  const dataRoomId = roomId.data.dataRoomId;

  const paging = pageInput({ limit: input.limit, cursor: input.cursor });
  if (!paging.ok) return paging;
  const after = paging.cursor
    ? decodeServiceCursor(ROOM_TREE_CURSOR, dataRoomId, paging.cursor)
    : null;
  if (paging.cursor && !after) return invalidCursor();

  try {
    const allowed = await callerHasPermission(who, {
      kind: "data_room.read",
      roomId: dataRoomId,
    });
    if (!allowed) return serviceNotFound();

    const { data, error } = await roomServiceClient().rpc(
      "service_list_data_room_tree",
      {
        p_workspace_id: who.workspaceId,
        p_data_room_id: dataRoomId,
        p_after_created_at: after?.at ?? null,
        p_after_id: after?.id ?? null,
        p_limit: paging.limit + 1,
      },
    );
    if (error) {
      logFailure("room tree", who, {
        dataRoomId,
        code: error.code,
        message: error.message,
      });
      return serviceServerError();
    }
    const rows = z.array(treeRowSchema).safeParse(data ?? []);
    if (!rows.success) {
      logFailure("room tree", who, { dataRoomId, issues: rows.error.issues });
      return serviceServerError();
    }
    return serviceOk({
      page: toServicePage(rows.data, paging.limit, {
        kind: ROOM_TREE_CURSOR,
        scope: dataRoomId,
        position: (row) => ({ at: row.created_at, id: row.id }),
        item: toTreeEntry,
      }),
    });
  } catch (error) {
    logFailure("room tree", who, { dataRoomId, error });
    return serviceServerError();
  }
};
