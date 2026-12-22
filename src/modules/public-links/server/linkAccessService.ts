import "server-only";

import type {
  ExtensionActor,
  ExtensionHookPayloads,
} from "@dockosha/extension-api";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { normalizeEmail } from "@/lib/email";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  callerAuditActor,
  callerAuditActorJson,
  parseServiceCaller,
  serviceFailure,
  serviceInvalidInput,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import type { Json } from "@/types/generated/supabase";

// A link's viewer access lists for an explicit caller (Pre-AI, item 4).
//
// "Access lists" are the viewer rules on a link, as in the product's help
// article "Room, folder, and document access lists":
// - every link has allow and block lists of emails and user groups;
// - a room link also has allow rules for the whole room, for folders and for
//   documents.
// Members' access to rooms (/api/data-rooms/access) is not part of this.
//
// get, grant and revoke run as security-definer, service-role SQL functions
// in supabase/migrations/20261222100400_link_access_services.sql. They repeat
// the checks of replace_link_alc_rules / replace_link_allowlist_rules for the
// caller's user (the app keeps calling those with its session): the user may
// edit the link's target; every folder and document is in the workspace and
// the link's room; every group is the workspace's own (a group from anywhere
// else gets the same answer as one that does not exist, and nothing ever
// lists a group's members); no email ends up both allowed and blocked.
//
// A change is written to the tables the viewer reads, so it applies from the
// next resolve. Each changed entry gets an audit row naming the actor and
// the link, folder or document (the Core audit trigger skips these tables).
//
// A revoke that removes a block entry, empties the allow list or removes the
// last room, folder or document rule makes the link easier to open: it needs
// `caller.capabilities.canWeakenGates`, else 403 `WEAKENING_NOT_ALLOWED` and
// nothing is written. Grants never weaken.
//
// Nothing is sent to add-ons here: grant and revoke return the
// `access.changed` event for the host wiring (item 6) to fire.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ServiceLinkAccessSubjects = {
  emails: string[];
  groupIds: string[];
};

/**
 * The viewer rules on a link. Group ids only, never members. A room link
 * also carries the link-wide `allowed` and `blocked` lists, which the
 * viewer applies to room links too.
 */
export type ServiceLinkAccessRules =
  | {
      kind: "document";
      linkId: string;
      allowed: ServiceLinkAccessSubjects;
      blocked: ServiceLinkAccessSubjects;
    }
  | {
      kind: "data_room";
      linkId: string;
      allowed: ServiceLinkAccessSubjects;
      blocked: ServiceLinkAccessSubjects;
      room: ServiceLinkAccessSubjects;
      folders: Array<{ folderId: string } & ServiceLinkAccessSubjects>;
      documents: Array<{ documentId: string } & ServiceLinkAccessSubjects>;
    };

/**
 * One rule to grant or revoke.
 * - `scope: link`: the link-wide allow or block list (any link).
 * - `scope: room | folder | document`: a room link's allow rules.
 * - `list: block` exists for the link scope only.
 */
export type ServiceLinkAccessEntry = {
  list: "allow" | "block";
  scope:
    | { kind: "link" }
    | { kind: "room" }
    | { kind: "folder"; folderId: string }
    | { kind: "document"; documentId: string };
  subject:
    { kind: "email"; email: string } | { kind: "group"; groupId: string };
};

/** What made an allowed revoke weaker, or why one was refused. */
export type LinkAccessWeakeningReason =
  "block_entry_removed" | "allow_list_removed" | "room_rules_removed";

export type LinkAccessChangedEvent = {
  point: "access.changed";
  payload: ExtensionHookPayloads["access.changed"];
};

export type LinkAccessErrorCode =
  | "INVALID_CALLER"
  | "INVALID_INPUT"
  | "INVALID_ACTOR"
  | "INVALID_ENTRY"
  | "INVALID_SCOPE"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "TARGET_NOT_FOUND"
  | "GROUP_NOT_FOUND"
  | "OVERLAPPING_RULES"
  | "WEAKENING_NOT_ALLOWED"
  | "SERVER_ERROR";

const STATUS_BY_CODE: Record<LinkAccessErrorCode, number> = {
  INVALID_CALLER: 400,
  INVALID_INPUT: 400,
  INVALID_ACTOR: 400,
  INVALID_ENTRY: 400,
  INVALID_SCOPE: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  TARGET_NOT_FOUND: 400,
  GROUP_NOT_FOUND: 400,
  OVERLAPPING_RULES: 409,
  WEAKENING_NOT_ALLOWED: 403,
  SERVER_ERROR: 500,
};

const isKnownCode = (code: string): code is LinkAccessErrorCode =>
  Object.prototype.hasOwnProperty.call(STATUS_BY_CODE, code);

const accessFailure = (code: LinkAccessErrorCode, message: string) =>
  serviceFailure(STATUS_BY_CODE[code], code, message);

export type LinkAccessServiceResult<Value extends object> = ServiceResult<
  Value,
  LinkAccessErrorCode
>;

export type LinkAccessChangeResult = LinkAccessServiceResult<{
  rules: ServiceLinkAccessRules;
  /** False when every entry was already in (or already out of) its list. */
  changed: boolean;
  /** How an allowed revoke weakened the link; empty for grants. */
  weakened: LinkAccessWeakeningReason[];
  /** The `access.changed` hook payload; null when nothing changed. */
  event: LinkAccessChangedEvent | null;
}>;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export const LINK_ACCESS_MAX_ENTRIES = 100;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Same rule as the SQL function: one "@", no spaces, at most 320 characters.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

const uuidSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

const emailSchema = z
  .string()
  .transform((value) => normalizeEmail(value))
  .pipe(z.string().min(3).max(320).regex(EMAIL_PATTERN, "Expected an email"));

const entrySchema = z
  .object({
    list: z.enum(["allow", "block"]),
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("link") }).strict(),
      z.object({ kind: z.literal("room") }).strict(),
      z.object({ kind: z.literal("folder"), folderId: uuidSchema }).strict(),
      z
        .object({ kind: z.literal("document"), documentId: uuidSchema })
        .strict(),
    ]),
    subject: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("email"), email: emailSchema }).strict(),
      z.object({ kind: z.literal("group"), groupId: uuidSchema }).strict(),
    ]),
  })
  .strict();

export const linkAccessGetInputSchema = z
  .object({ linkId: uuidSchema })
  .strict();

export const linkAccessChangeInputSchema = z
  .object({
    linkId: uuidSchema,
    entries: z.array(entrySchema).min(1).max(LINK_ACCESS_MAX_ENTRIES),
  })
  .strict();

export type LinkAccessGetInput = z.input<typeof linkAccessGetInputSchema>;
export type LinkAccessChangeInput = z.input<typeof linkAccessChangeInputSchema>;

/** An entry as the SQL function takes it. */
const toSqlEntry = (entry: z.output<typeof entrySchema>) => ({
  list: entry.list,
  scope: entry.scope.kind,
  target_id:
    entry.scope.kind === "folder"
      ? entry.scope.folderId
      : entry.scope.kind === "document"
        ? entry.scope.documentId
        : null,
  subject: entry.subject.kind,
  value:
    entry.subject.kind === "email"
      ? entry.subject.email
      : entry.subject.groupId,
});

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

/**
 * The functions from `20261222100400_link_access_services.sql`, newer than
 * the generated types, called through this narrow schema.
 */
type LinkAccessDatabase = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: {
      service_get_link_access: {
        Args: { p_user_id: string; p_workspace_id: string; p_link_id: string };
        Returns: Json;
      };
      service_change_link_access: {
        Args: {
          p_user_id: string;
          p_workspace_id: string;
          p_actor: Json;
          p_link_id: string;
          p_mode: "grant" | "revoke";
          p_entries: Json;
          p_allow_weaken: boolean;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

const linkAccessClient = (): SupabaseClient<LinkAccessDatabase> =>
  createSupabaseServiceClient() as unknown as SupabaseClient<LinkAccessDatabase>;

const subjectsSchema = z.object({
  emails: z.array(z.string()),
  group_ids: z.array(z.string()),
});

const rulesSchema = z.object({
  kind: z.enum(["document", "data_room"]),
  link_id: z.string(),
  document_id: z.string().nullable(),
  data_room_id: z.string().nullable(),
  allowed: subjectsSchema,
  blocked: subjectsSchema,
  room: subjectsSchema.nullable(),
  folders: z.array(subjectsSchema.extend({ folder_id: z.string() })),
  documents: z.array(subjectsSchema.extend({ document_id: z.string() })),
});

type SqlRules = z.infer<typeof rulesSchema>;

const weakeningReasonSchema = z.enum([
  "block_entry_removed",
  "allow_list_removed",
  "room_rules_removed",
]);

const failureAnswerSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
  reasons: z.array(weakeningReasonSchema).optional(),
});

const getAnswerSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), rules: rulesSchema }),
  failureAnswerSchema,
]);

const changeAnswerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    changed: z.boolean(),
    weakened: z.array(weakeningReasonSchema),
    rules: rulesSchema,
  }),
  failureAnswerSchema,
]);

const toSubjects = (
  value: z.infer<typeof subjectsSchema>,
): ServiceLinkAccessSubjects => ({
  emails: value.emails,
  groupIds: value.group_ids,
});

const toRules = (rules: SqlRules): ServiceLinkAccessRules =>
  rules.kind === "data_room"
    ? {
        kind: "data_room",
        linkId: rules.link_id,
        allowed: toSubjects(rules.allowed),
        blocked: toSubjects(rules.blocked),
        room: toSubjects(rules.room ?? { emails: [], group_ids: [] }),
        folders: rules.folders.map((rule) => ({
          folderId: rule.folder_id,
          ...toSubjects(rule),
        })),
        documents: rules.documents.map((rule) => ({
          documentId: rule.document_id,
          ...toSubjects(rule),
        })),
      }
    : {
        kind: "document",
        linkId: rules.link_id,
        allowed: toSubjects(rules.allowed),
        blocked: toSubjects(rules.blocked),
      };

const WEAKENING_WORDS: Record<LinkAccessWeakeningReason, string> = {
  block_entry_removed: "remove a block-list entry",
  allow_list_removed: "remove the allow list",
  room_rules_removed: "remove the room, folder and document rules",
};

const mapFailureAnswer = (answer: z.infer<typeof failureAnswerSchema>) => {
  if (!isKnownCode(answer.code)) {
    return accessFailure("SERVER_ERROR", "Unable to change the access lists");
  }
  if (answer.code === "WEAKENING_NOT_ALLOWED" && answer.reasons?.length) {
    return accessFailure(
      "WEAKENING_NOT_ALLOWED",
      `This change would make the link easier to open (${answer.reasons
        .map((reason) => WEAKENING_WORDS[reason])
        .join(", ")}). It needs permission to weaken link gates.`,
    );
  }
  return accessFailure(answer.code, answer.message);
};

const toExtensionActor = (caller: ServiceCaller): ExtensionActor => {
  const actor = callerAuditActor(caller);
  return actor.type === "member"
    ? { type: "member", userId: actor.userId }
    : { type: actor.type, ref: actor.ref };
};

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * The link's viewer access lists. Needs the right to read the link's target;
 * a link the caller's user may not read is "not found".
 */
export const getLinkAccess = async (
  callerInput: ServiceCaller,
  input: unknown,
): Promise<LinkAccessServiceResult<{ rules: ServiceLinkAccessRules }>> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;
  const parsed = linkAccessGetInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("Invalid link id");

  try {
    const { data, error } = await linkAccessClient().rpc(
      "service_get_link_access",
      {
        p_user_id: caller.userId,
        p_workspace_id: caller.workspaceId,
        p_link_id: parsed.data.linkId,
      },
    );
    if (error) {
      console.error("[link-access-service] read failed", {
        linkId: parsed.data.linkId,
        error,
      });
      return serviceServerError("Unable to read the access lists");
    }
    const answer = getAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[link-access-service] unexpected read answer", {
        linkId: parsed.data.linkId,
        issues: answer.error.issues,
      });
      return serviceServerError("Unable to read the access lists");
    }
    if (!answer.data.ok) return mapFailureAnswer(answer.data);
    return serviceOk({ rules: toRules(answer.data.rules) });
  } catch (error) {
    console.error("[link-access-service] read failed", {
      linkId: parsed.data.linkId,
      error,
    });
    return serviceServerError("Unable to read the access lists");
  }
};

const changeLinkAccess = async (
  mode: "grant" | "revoke",
  callerInput: ServiceCaller,
  input: unknown,
): Promise<LinkAccessChangeResult> => {
  const callerResult = parseServiceCaller(callerInput);
  if (!callerResult.ok) return callerResult;
  const caller = callerResult.caller;
  const parsed = linkAccessChangeInputSchema.safeParse(input);
  if (!parsed.success) return serviceInvalidInput("Invalid access entries");
  const { linkId, entries } = parsed.data;

  try {
    const { data, error } = await linkAccessClient().rpc(
      "service_change_link_access",
      {
        p_user_id: caller.userId,
        p_workspace_id: caller.workspaceId,
        p_actor: callerAuditActorJson(caller),
        p_link_id: linkId,
        p_mode: mode,
        p_entries: entries.map(toSqlEntry),
        p_allow_weaken: caller.capabilities?.canWeakenGates === true,
      },
    );
    if (error) {
      console.error("[link-access-service] change failed", {
        linkId,
        mode,
        error,
      });
      return serviceServerError("Unable to change the access lists");
    }
    const answer = changeAnswerSchema.safeParse(data);
    if (!answer.success) {
      console.error("[link-access-service] unexpected change answer", {
        linkId,
        mode,
        issues: answer.error.issues,
      });
      return serviceServerError("Unable to change the access lists");
    }
    if (!answer.data.ok) return mapFailureAnswer(answer.data);

    const rules = answer.data.rules;
    // Emit point for `access.changed` (item 6 host wiring): the viewer rules
    // of this link's room or document changed.
    const event: LinkAccessChangedEvent | null = answer.data.changed
      ? {
          point: "access.changed",
          payload: {
            workspaceId: caller.workspaceId,
            scope: rules.data_room_id
              ? { kind: "data_room", dataRoomId: rules.data_room_id }
              : { kind: "document", documentId: rules.document_id ?? "" },
            userId: null,
            actor: toExtensionActor(caller),
          },
        }
      : null;

    return serviceOk({
      rules: toRules(rules),
      changed: answer.data.changed,
      weakened: answer.data.weakened,
      event,
    });
  } catch (error) {
    console.error("[link-access-service] change failed", {
      linkId,
      mode,
      error,
    });
    return serviceServerError("Unable to change the access lists");
  }
};

/**
 * Adds entries to the link's lists (all or none). Granting never weakens a
 * gate. Refused when a folder, document or group is not the workspace's and
 * the link room's, or when an email would be both allowed and blocked.
 * Entries already present change nothing.
 */
export const grantLinkAccess = (
  caller: ServiceCaller,
  input: unknown,
): Promise<LinkAccessChangeResult> => changeLinkAccess("grant", caller, input);

/**
 * Removes entries from the link's lists (all or none). Removing a block
 * entry, the last allow-list entry or the last room, folder or document rule
 * needs `caller.capabilities.canWeakenGates`. Entries not present change
 * nothing.
 */
export const revokeLinkAccess = (
  caller: ServiceCaller,
  input: unknown,
): Promise<LinkAccessChangeResult> => changeLinkAccess("revoke", caller, input);
