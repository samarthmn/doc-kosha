import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  auditActorJson,
  type AuditActor,
  type AuditActorDisplay,
} from "@/server/audit";
import type { Json } from "@/types/generated/supabase";

// Who is calling a Core service (Pre-AI, item 1).
//
// Sprint 3 services read the user from the session cookie and lean on
// row-level security. An API key or a delegated grant has no session, so
// every Core service that the add-on can reach takes an explicit caller:
//
// - `workspaceId`: the workspace the call is about.
// - `userId`: the member whose current rights apply. Core checks them on
//   every call through the service-role SQL helpers in
//   supabase/migrations/20261222100000_service_callers.sql.
// - `actor`: who the audit log names. `member` in the app, `key` for an API
//   key (`key:<keyId>`), `agent` for a delegated grant (`grant:<grantId>`).
//
// The add-on narrows by key or grant scope before it calls; a caller never
// widens what `userId` may do. App routes keep their session paths and build
// a member caller with `memberCallerFromSessionUser` when they call a shared
// service.
//
// `ServiceCaller` is declared again in `packages/extension-api` (the add-on
// cannot import app code). Keep both shapes identical.

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `key:<keyId>` and `grant:<grantId>`. The id part follows the
 * `audit_events_actor_ref_check` rule, so the whole reference stays within
 * 200 characters, has no spaces and no "@", and can never be a secret.
 */
const KEY_ACTOR_REF_PATTERN = /^key:[A-Za-z0-9][A-Za-z0-9._-]{0,195}$/;
const GRANT_ACTOR_REF_PATTERN = /^grant:[A-Za-z0-9][A-Za-z0-9._-]{0,193}$/;

export type ServiceCallerMemberActor = { type: "member"; userId: string };
/**
 * `name` is the display name of the key or the connected agent, saved with
 * each audit entry so the entry keeps it after the key or connection is gone.
 * Never a secret or a hash.
 */
export type ServiceCallerKeyActor = { type: "key"; ref: string; name?: string };
export type ServiceCallerAgentActor = {
  type: "agent";
  ref: string;
  name?: string;
};

export type ServiceCallerActor =
  ServiceCallerMemberActor | ServiceCallerKeyActor | ServiceCallerAgentActor;

export type ServiceCaller = {
  workspaceId: string;
  /** The member whose current rights apply. */
  userId: string;
  /** The audit actor. */
  actor: ServiceCallerActor;
  /**
   * Extra rights the add-on grants this call. Each defaults to false.
   * `canWeakenGates`: may make a link easier to open (remove or replace a
   * password, remove an NDA, email check or access-list entry, extend
   * expiry, allow downloads, remove a watermark). Same shape as
   * `@dockosha/extension-api`.
   */
  capabilities?: { canWeakenGates?: boolean };
};

const uuidSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

// At most what set_audit_actor accepts. A blank name counts as none.
const actorNameSchema = z
  .string()
  .trim()
  .max(200)
  .transform((name) => name || undefined)
  .optional();

const serviceCallerActorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("member"), userId: uuidSchema }).strict(),
  z
    .object({
      type: z.literal("key"),
      ref: z.string().regex(KEY_ACTOR_REF_PATTERN, "Expected key:<keyId>"),
      name: actorNameSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("agent"),
      ref: z
        .string()
        .regex(GRANT_ACTOR_REF_PATTERN, "Expected grant:<grantId>"),
      name: actorNameSchema,
    })
    .strict(),
]);

/**
 * Validates a caller. Ids are lower-cased. A member actor must name the same
 * user as `userId`: a member never acts for someone else.
 */
export const serviceCallerSchema = z
  .object({
    workspaceId: uuidSchema,
    userId: uuidSchema,
    actor: serviceCallerActorSchema,
    capabilities: z
      .object({ canWeakenGates: z.boolean().optional() })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((caller, ctx) => {
    if (
      caller.actor.type === "member" &&
      caller.actor.userId !== caller.userId
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A member actor must be the caller's own user",
        path: ["actor", "userId"],
      });
    }
  });

// ---------------------------------------------------------------------------
// Service results
// ---------------------------------------------------------------------------

/** An expected refusal. Services return it and never throw for it. */
export type ServiceFailure<Code extends string = string> = {
  ok: false;
  /** The HTTP status a route should answer with. */
  status: number;
  /** A short machine code, for example `FORBIDDEN`. */
  code: Code;
  /** A message safe to show the caller. Never a secret or a stack trace. */
  message: string;
};

export type ServiceSuccess<Value extends object = Record<never, never>> = {
  ok: true;
} & Value;

export type ServiceResult<
  Value extends object = Record<never, never>,
  Code extends string = string,
> = ServiceSuccess<Value> | ServiceFailure<Code>;

/** `{ ok: true, ...value }`. */
export const serviceOk = <Value extends object = Record<never, never>>(
  value?: Value,
): ServiceSuccess<Value> =>
  ({ ...(value ?? {}), ok: true }) as ServiceSuccess<Value>;

/** `{ ok: false, status, code, message }`. */
export const serviceFailure = <Code extends string>(
  status: number,
  code: Code,
  message: string,
): ServiceFailure<Code> => ({ ok: false, status, code, message });

export const serviceInvalidInput = (
  message = "Invalid input",
): ServiceFailure<"INVALID_INPUT"> =>
  serviceFailure(400, "INVALID_INPUT", message);

export const serviceForbidden = (
  message = "You do not have access to this resource.",
): ServiceFailure<"FORBIDDEN"> => serviceFailure(403, "FORBIDDEN", message);

/**
 * Use for a missing resource and for one the caller may not see, with the
 * same message, so an id from elsewhere reveals nothing.
 */
export const serviceNotFound = (
  message = "Not found",
): ServiceFailure<"NOT_FOUND"> => serviceFailure(404, "NOT_FOUND", message);

export const serviceConflict = <Code extends string = "CONFLICT">(
  message: string,
  code: Code = "CONFLICT" as Code,
): ServiceFailure<Code> => serviceFailure(409, code, message);

export const serviceServerError = (
  message = "Server error",
): ServiceFailure<"SERVER_ERROR"> =>
  serviceFailure(500, "SERVER_ERROR", message);

export const isServiceFailure = <Code extends string>(result: {
  ok: boolean;
}): result is ServiceFailure<Code> => result.ok === false;

// ---------------------------------------------------------------------------
// Building and reading callers
// ---------------------------------------------------------------------------

/**
 * Parses an untrusted caller (for example one an add-on passed to a host
 * service). An invalid caller is a 400 `INVALID_CALLER`.
 */
export const parseServiceCaller = (
  value: unknown,
): ServiceResult<{ caller: ServiceCaller }, "INVALID_CALLER"> => {
  const parsed = serviceCallerSchema.safeParse(value);
  if (!parsed.success) {
    return serviceFailure(400, "INVALID_CALLER", "The caller is not valid.");
  }
  return serviceOk({ caller: parsed.data });
};

/**
 * The app's caller: the signed-in user, acting as a member of `workspaceId`.
 * Null when nobody is signed in or an id is not a uuid. It grants nothing by
 * itself; every service checks the user's rights.
 */
export const memberCallerFromSessionUser = (
  workspaceId: string,
  user: { id: string } | null | undefined,
): ServiceCaller | null => {
  if (!user) return null;
  const parsed = serviceCallerSchema.safeParse({
    workspaceId,
    userId: user.id,
    actor: { type: "member", userId: user.id },
  });
  return parsed.success ? parsed.data : null;
};

/**
 * The member actor of the caller's user. SQL functions that need a creating
 * user and check it as a member (such as `create_data_room_with_tree`, which
 * refuses any other actor) take this; the audit actor is set separately.
 */
export const callerMemberActor = (
  caller: ServiceCaller,
): AuditActor & { type: "member"; userId: string } => ({
  type: "member",
  userId: caller.userId.toLowerCase(),
});

/** The caller's audit actor in the `AuditActor` shape (`@/server/audit`). */
export const callerAuditActor = (caller: ServiceCaller): AuditActor => {
  const actor = caller.actor;
  switch (actor.type) {
    case "member":
      return { type: "member", userId: actor.userId.toLowerCase() };
    case "key":
      return { type: "key", ref: actor.ref };
    case "agent":
      return { type: "agent", ref: actor.ref };
  }
};

/**
 * The name an audit entry shows for the caller: the key's or the connected
 * agent's own name. Kept apart from `callerAuditActor`, which also names the
 * actor of jobs and hooks. A member's name comes from the database.
 */
export const callerAuditActorDisplay = (
  caller: ServiceCaller,
): AuditActorDisplay =>
  caller.actor.type === "member" ? {} : { name: caller.actor.name ?? null };

/**
 * The jsonb `set_audit_actor(actor jsonb)` accepts for the caller:
 * `{ type: "member", userId }`, `{ type: "key", ref: "key:<id>", name? }` or
 * `{ type: "agent", ref: "grant:<id>", name? }`. Throws on an invalid caller, as
 * `auditActorJson` does; parse untrusted callers first.
 */
export const callerAuditActorJson = (
  caller: ServiceCaller,
): { [key: string]: Json } =>
  auditActorJson(callerAuditActor(caller), callerAuditActorDisplay(caller));

// ---------------------------------------------------------------------------
// Rights checks
// ---------------------------------------------------------------------------

/**
 * One right of the caller's user, checked by a service-role SQL helper with
 * the same rules as the `auth.uid()` helper named beside it.
 */
export type CallerPermission =
  /** `can_access_workspace_documents`: documents outside rooms, read. */
  | { kind: "workspace_documents.read" }
  /** `can_edit_workspace_documents`: documents outside rooms, edit. */
  | { kind: "workspace_documents.edit" }
  /** `can_access_data_room`. */
  | { kind: "data_room.read"; roomId: string }
  /** `can_edit_data_room`. */
  | { kind: "data_room.edit"; roomId: string }
  /** `can_create_data_room`. */
  | { kind: "data_room.create" }
  /** `has_workspace_role(ws, ['owner'])`. */
  | { kind: "workspace.owner" };

// The helpers from 20261222100000_service_callers.sql are newer than the
// generated database types, so they are called through this narrow shape.
type UserRightsArgs =
  | { p_user_id: string; p_workspace_id: string }
  | { p_user_id: string; p_room_id: string };

type UserRightsFunction =
  | "user_can_access_workspace_documents"
  | "user_can_edit_workspace_documents"
  | "user_can_access_data_room"
  | "user_can_edit_data_room"
  | "user_can_create_data_room"
  | "user_is_workspace_owner";

type UserRightsClient = {
  rpc: (
    fn: UserRightsFunction,
    args: UserRightsArgs,
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

const WORKSPACE_RIGHTS_FUNCTION = {
  "workspace_documents.read": "user_can_access_workspace_documents",
  "workspace_documents.edit": "user_can_edit_workspace_documents",
  "data_room.create": "user_can_create_data_room",
  "workspace.owner": "user_is_workspace_owner",
} as const satisfies Record<string, UserRightsFunction>;

/** Null: the database did not say. Never a yes, and not a lasting no either. */
export type CallerPermissionReader = (
  caller: ServiceCaller,
  permission: CallerPermission,
) => Promise<boolean | null>;

/**
 * Whether the caller's user has the right now, in the caller's workspace.
 * Room rights also require the room to belong to `caller.workspaceId`. An
 * invalid caller or id gives false; a database error or a thrown error gives
 * null, so that work can be tried again instead of being refused for good.
 * Key and grant scopes are the add-on's to check before calling.
 */
export const readCallerPermission: CallerPermissionReader = async (
  caller,
  permission,
) => {
  const parsed = serviceCallerSchema.safeParse(caller);
  if (!parsed.success) return false;
  const { userId, workspaceId } = parsed.data;

  try {
    const supabase = createSupabaseServiceClient();
    const rights = supabase as unknown as UserRightsClient;
    let answer: { data: unknown; error: unknown };

    switch (permission.kind) {
      case "workspace_documents.read":
      case "workspace_documents.edit":
      case "data_room.create":
      case "workspace.owner":
        answer = await rights.rpc(WORKSPACE_RIGHTS_FUNCTION[permission.kind], {
          p_user_id: userId,
          p_workspace_id: workspaceId,
        });
        break;
      case "data_room.read":
      case "data_room.edit": {
        if (!UUID_PATTERN.test(permission.roomId)) return false;
        const roomId = permission.roomId.toLowerCase();
        const room = await supabase
          .from("data_rooms")
          .select("id")
          .eq("id", roomId)
          .eq("workspace_id", workspaceId)
          .maybeSingle();
        if (room.error) {
          console.error("[service-caller] room lookup failed", room.error);
          return null;
        }
        if (!room.data) return false;
        answer = await rights.rpc(
          permission.kind === "data_room.read"
            ? "user_can_access_data_room"
            : "user_can_edit_data_room",
          { p_user_id: userId, p_room_id: roomId },
        );
        break;
      }
      default:
        return false;
    }

    if (answer.error) {
      console.error("[service-caller] rights check failed", {
        kind: permission.kind,
        error: answer.error,
      });
      return null;
    }
    return answer.data === true;
  } catch (error) {
    console.error("[service-caller] rights check failed", {
      kind: permission.kind,
      error,
    });
    return null;
  }
};

/** The same, closed: a right that cannot be read counts as missing. */
export const callerHasPermission = async (
  caller: ServiceCaller,
  permission: CallerPermission,
): Promise<boolean> =>
  (await readCallerPermission(caller, permission)) === true;
