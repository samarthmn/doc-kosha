import { z } from "zod";
import type {
  AuditLogActorFilter,
  AuditLogFilters,
  AuditLogScope,
} from "@dockosha/extension-api";
import { AUDIT_ACTOR_TYPES } from "@/lib/auditActors";

// Browser side of list_audit_events / list_audit_actors
// (supabase/migrations/20261218100200_audit_log_paging.sql). Both run with the
// signed-in user's rights, so the owner-only row policy on audit_events
// decides what comes back.

/** Rows per screen page. list_audit_events caps a page at 200. */
export const AUDIT_LOG_PAGE_SIZE = 50;

/** The last row of a page. `createdAt` is the database's own text, never re-formatted, so microseconds survive. */
export type AuditLogCursor = { createdAt: string; id: string };

const nullableText = z.string().nullable().optional().default(null);

const auditLogEntrySchema = z.object({
  id: z.string().min(1),
  created_at: z.string().min(1),
  event_type: z.string(),
  resource_type: z.string(),
  action: z.string(),
  resource_kind: nullableText,
  resource_name: nullableText,
  resource_id: nullableText,
  actor_type: z.string(),
  actor_ref: nullableText,
  actor_user_id: nullableText,
  actor_name: nullableText,
  actor_email: nullableText,
  document_id: nullableText,
  document_name: nullableText,
  data_room_id: nullableText,
  data_room_name: nullableText,
  metadata: z.unknown().optional().default(null),
});

export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

const auditLogActorSchema = z.object({
  actor_type: z.enum(AUDIT_ACTOR_TYPES).catch("unknown"),
  actor_user_id: nullableText,
  actor_ref: nullableText,
  actor_email: nullableText,
  actor_name: nullableText,
  event_count: z.coerce.number().int().nonnegative().catch(0),
  last_event_at: nullableText,
});

export type AuditLogActor = z.infer<typeof auditLogActorSchema>;

// The two functions are newer than the generated Database types, so they are
// called through this narrow shape instead of editing the generated file.
type AuditLogRpcClient = {
  rpc: (
    fn: "list_audit_events" | "list_audit_actors",
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

export class AuditLogQueryError extends Error {
  readonly detail: unknown;

  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = "AuditLogQueryError";
    this.detail = detail;
  }
}

/** Scope parameters of both functions. */
export const auditLogScopeParams = (
  workspaceId: string,
  scope: AuditLogScope,
): {
  p_workspace_id: string;
  p_document_id: string | null;
  p_data_room_id: string | null;
} =>
  scope.kind === "document"
    ? {
        p_workspace_id: workspaceId,
        p_document_id: scope.documentId,
        p_data_room_id: scope.dataRoomId ?? null,
      }
    : {
        p_workspace_id: workspaceId,
        p_document_id: null,
        p_data_room_id: scope.dataRoomId,
      };

/** Filter parameters of list_audit_events. */
export const auditLogFilterParams = (filters: AuditLogFilters) => ({
  p_from: filters.from,
  p_to: filters.to,
  p_actions: filters.actions.length > 0 ? [...filters.actions] : null,
  p_actor_type: filters.actor?.type ?? null,
  p_actor_user_id: filters.actor?.userId ?? null,
  p_actor_ref: filters.actor?.ref ?? null,
  p_actor_email:
    filters.actor?.type === "viewer" ? (filters.actor.email ?? null) : null,
});

const asClient = (client: unknown): AuditLogRpcClient =>
  client as AuditLogRpcClient;

export type AuditLogPage = {
  entries: AuditLogEntry[];
  /** Cursor for the next page, or null when this was the last page. */
  nextCursor: AuditLogCursor | null;
};

/**
 * One page of entries after `cursor` (or the newest page). Asks for one row
 * more than it shows, so the screen knows whether an older page exists.
 */
export const fetchAuditLogPage = async (
  client: unknown,
  args: {
    workspaceId: string;
    scope: AuditLogScope;
    filters: AuditLogFilters;
    cursor: AuditLogCursor | null;
    pageSize?: number;
  },
): Promise<AuditLogPage> => {
  const pageSize = args.pageSize ?? AUDIT_LOG_PAGE_SIZE;
  const { data, error } = await asClient(client).rpc("list_audit_events", {
    ...auditLogScopeParams(args.workspaceId, args.scope),
    ...auditLogFilterParams(args.filters),
    p_cursor_created_at: args.cursor?.createdAt ?? null,
    p_cursor_id: args.cursor?.id ?? null,
    p_limit: pageSize + 1,
  });
  if (error) {
    throw new AuditLogQueryError("list_audit_events failed", error);
  }
  const parsed = z.array(auditLogEntrySchema).safeParse(data ?? []);
  if (!parsed.success) {
    throw new AuditLogQueryError(
      "list_audit_events returned an unexpected shape",
      parsed.error,
    );
  }
  const rows = parsed.data;
  const entries = rows.slice(0, pageSize);
  const last = entries[entries.length - 1];
  return {
    entries,
    nextCursor:
      rows.length > pageSize && last
        ? { createdAt: last.created_at, id: last.id }
        : null,
  };
};

/** The distinct actors in a scope, most recently active first. */
export const fetchAuditLogActors = async (
  client: unknown,
  args: { workspaceId: string; scope: AuditLogScope },
): Promise<AuditLogActor[]> => {
  const { data, error } = await asClient(client).rpc(
    "list_audit_actors",
    auditLogScopeParams(args.workspaceId, args.scope),
  );
  if (error) {
    throw new AuditLogQueryError("list_audit_actors failed", error);
  }
  const parsed = z.array(auditLogActorSchema).safeParse(data ?? []);
  if (!parsed.success) {
    throw new AuditLogQueryError(
      "list_audit_actors returned an unexpected shape",
      parsed.error,
    );
  }
  return parsed.data;
};

/** The actor filter for one row of list_audit_actors. */
export const actorFilterFor = (actor: AuditLogActor): AuditLogActorFilter => ({
  type: actor.actor_type,
  userId: actor.actor_user_id,
  ref: actor.actor_ref,
  email: actor.actor_type === "viewer" ? actor.actor_email : null,
});
