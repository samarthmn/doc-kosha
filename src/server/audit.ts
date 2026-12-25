import { z } from "zod";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Database, Json } from "@/types/generated/supabase";

// Who did what on each audit entry (Sprint 3, task 13).
//
// The database side lives in supabase/migrations/20261218100100_audit_actor.sql:
// columns audit_events.actor_type / actor_ref, set_audit_actor(actor jsonb),
// and the trigger that reads it. This module is the server side: the actor
// type, the jsonb the SQL functions accept, and a writer for audit rows that
// the server records itself (service role, so the actor is always explicit).

export const AUDIT_ACTOR_TYPES = [
  "member",
  "viewer",
  "key",
  "agent",
  "system",
  "unknown",
] as const;

export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

/**
 * Same shape as `JobActor` in `src/server/jobs/types.ts`, so a queued job can
 * hand its actor straight to the audit writer.
 *
 * - `member`: needs `userId`.
 * - `viewer`: a public-link viewer; `linkId` becomes the reference
 *   `link:<linkId>` unless `ref` is given.
 * - `key`, `agent`: need `ref` (a key id or agent name, never the secret).
 * - `system`: `ref` names the component, for example `jobs.room_zip`.
 * - `unknown`: nothing else is recorded.
 *
 * `viewerKey` is accepted for compatibility with `JobActor` and is never
 * written to the audit log.
 */
export type AuditActor = {
  type: AuditActorType;
  userId?: string;
  ref?: string;
  linkId?: string;
  viewerKey?: string;
};

/** Optional display fields stored beside the actor (never credentials). */
export type AuditActorDisplay = {
  name?: string | null;
  email?: string | null;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same rule as the `audit_events_actor_ref_check` constraint. */
const ACTOR_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_]{0,99}$/;

const uuidSchema = z.string().regex(UUID_PATTERN, "Expected a uuid");

const auditActorSchema = z
  .object({
    type: z.enum(AUDIT_ACTOR_TYPES),
    userId: uuidSchema.optional(),
    ref: z
      .string()
      .trim()
      .regex(ACTOR_REF_PATTERN, "Expected a short reference, not a secret")
      .optional(),
    linkId: uuidSchema.optional(),
    viewerKey: z.string().max(200).optional(),
  })
  .superRefine((actor, ctx) => {
    if (actor.type === "member" && !actor.userId) {
      ctx.addIssue({
        code: "custom",
        message: "A member actor needs userId",
        path: ["userId"],
      });
    }
    if ((actor.type === "key" || actor.type === "agent") && !actor.ref) {
      ctx.addIssue({
        code: "custom",
        message: "A key or agent actor needs ref",
        path: ["ref"],
      });
    }
  });

// Display fields are shortened, never rejected, so an odd name cannot drop
// an audit row.
const auditActorDisplaySchema = z.object({
  name: z
    .string()
    .nullish()
    .transform((value) => value?.trim().slice(0, 200) ?? null),
  email: z
    .string()
    .nullish()
    .transform((value) => value?.trim().slice(0, 320) ?? null),
});

const emptyToNull = (value: string | null | undefined): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

/** The audit_events actor columns for an actor (mirrors set_audit_actor). */
export type AuditActorColumns = {
  actor_type: AuditActorType;
  actor_ref: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
};

/**
 * Validates an actor and returns the audit_events actor columns, using the
 * same rules as `set_audit_actor` in SQL. Throws on an invalid actor.
 */
export const auditActorColumns = (
  actor: AuditActor,
  display: AuditActorDisplay = {},
): AuditActorColumns => {
  const parsed = auditActorSchema.parse(actor);
  const shown = auditActorDisplaySchema.parse(display);
  const name = emptyToNull(shown.name);
  const email = emptyToNull(shown.email);
  const ref = emptyToNull(parsed.ref);

  switch (parsed.type) {
    case "member":
      return {
        actor_type: "member",
        actor_ref: null,
        actor_user_id: (parsed.userId ?? "").toLowerCase(),
        actor_name: name,
        actor_email: email,
      };
    case "viewer":
      return {
        actor_type: "viewer",
        actor_ref:
          ref ?? (parsed.linkId ? `link:${parsed.linkId.toLowerCase()}` : null),
        actor_user_id: null,
        actor_name: name,
        actor_email: email,
      };
    case "key":
    case "agent":
    case "system":
      return {
        actor_type: parsed.type,
        actor_ref: ref,
        actor_user_id: null,
        actor_name: name,
        actor_email: email,
      };
    case "unknown":
    default:
      return {
        actor_type: "unknown",
        actor_ref: null,
        actor_user_id: null,
        actor_name: null,
        actor_email: null,
      };
  }
};

/**
 * The jsonb that `set_audit_actor(actor jsonb)` accepts:
 * `{ type, userId?, ref?, linkId?, name?, email? }`. Validated here; the SQL
 * function validates again. `viewerKey` is left out.
 */
export const auditActorJson = (
  actor: AuditActor,
  display: AuditActorDisplay = {},
): { [key: string]: Json } => {
  const parsed = auditActorSchema.parse(actor);
  const shown = auditActorDisplaySchema.parse(display);
  const json: { [key: string]: Json } = { type: parsed.type };
  if (parsed.userId) json.userId = parsed.userId.toLowerCase();
  const ref = emptyToNull(parsed.ref);
  if (ref) json.ref = ref;
  if (parsed.linkId) json.linkId = parsed.linkId.toLowerCase();
  const name = emptyToNull(shown.name);
  if (name) json.name = name;
  const email = emptyToNull(shown.email);
  if (email) json.email = email;
  return json;
};

type GeneratedAuditEventInsert =
  Database["public"]["Tables"]["audit_events"]["Insert"];

// The generated types predate actor_type / actor_ref; this narrow local type
// adds them until the types are regenerated.
type AuditEventInsert = GeneratedAuditEventInsert & {
  actor_type: AuditActorType;
  actor_ref: string | null;
};

export type ServerAuditEventInput = {
  workspaceId: string;
  actor: AuditActor;
  /** Display name and email shown beside the actor. Never a credential. */
  actorDisplay?: AuditActorDisplay;
  /** Lowercase snake_case, for example `comment_thread_created`. */
  eventType: string;
  /** Lowercase snake_case, for example `comment_threads`. */
  resourceType: string;
  resourceId?: string | null;
  documentId?: string | null;
  dataRoomId?: string | null;
  metadata?: { [key: string]: Json | undefined };
};

const serverAuditEventSchema = z.object({
  workspaceId: uuidSchema,
  eventType: z.string().regex(EVENT_NAME_PATTERN),
  resourceType: z.string().regex(EVENT_NAME_PATTERN),
  resourceId: uuidSchema.nullish(),
  documentId: uuidSchema.nullish(),
  dataRoomId: uuidSchema.nullish(),
});

export type ServerAuditEventResult =
  { ok: true } | { ok: false; error: unknown };

/**
 * Records one audit row from the server with an explicit actor. Uses the
 * service role, so the caller must have checked access first. Never throws:
 * an invalid input or a failed insert is returned as `{ ok: false }`.
 */
export const recordServerAuditEvent = async (
  input: ServerAuditEventInput,
): Promise<ServerAuditEventResult> => {
  try {
    const parsed = serverAuditEventSchema.parse({
      workspaceId: input.workspaceId,
      eventType: input.eventType,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      documentId: input.documentId ?? null,
      dataRoomId: input.dataRoomId ?? null,
    });
    const actorColumns = auditActorColumns(input.actor, input.actorDisplay);

    const metadata: { [key: string]: Json } = {};
    for (const [key, value] of Object.entries(input.metadata ?? {})) {
      if (value !== undefined) metadata[key] = value;
    }

    const row: AuditEventInsert = {
      workspace_id: parsed.workspaceId,
      ...actorColumns,
      event_type: parsed.eventType,
      resource_type: parsed.resourceType,
      resource_id: parsed.resourceId ?? null,
      data_room_id: parsed.dataRoomId ?? null,
      document_id: parsed.documentId ?? null,
      metadata,
    };

    const supabase = createSupabaseServiceClient();
    const { error } = await supabase
      .from("audit_events")
      .insert(row as GeneratedAuditEventInsert);
    if (error) return { ok: false, error };
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
};
