// Display text for the actor of an audit entry, from the actor fields that
// list_audit_events / list_audit_actors return
// (supabase/migrations/20261218100200_audit_log_paging.sql). Nothing here
// looks anything up: an actor the database cannot name is shown honestly,
// never as a member.

export const AUDIT_ACTOR_TYPES = [
  "member",
  "viewer",
  "key",
  "agent",
  "system",
  "unknown",
] as const;

export type AuditActorTypeKey = (typeof AUDIT_ACTOR_TYPES)[number];

export const AUDIT_ACTOR_TYPE_LABELS: Record<AuditActorTypeKey, string> = {
  member: "Member",
  viewer: "Viewer",
  key: "API key",
  agent: "Agent",
  system: "System",
  unknown: "Unknown",
};

const FALLBACK_ACTOR_LABELS: Record<AuditActorTypeKey, string> = {
  member: "Workspace member",
  viewer: "Viewer",
  key: "API key",
  agent: "Agent",
  system: "System",
  unknown: "Unknown actor",
};

export const isAuditActorType = (value: unknown): value is AuditActorTypeKey =>
  typeof value === "string" &&
  (AUDIT_ACTOR_TYPES as readonly string[]).includes(value);

/** An unexpected or missing type counts as unknown. */
export const normalizeAuditActorType = (value: unknown): AuditActorTypeKey =>
  isAuditActorType(value) ? value : "unknown";

const clean = (value: string | null | undefined): string =>
  typeof value === "string" ? value.trim() : "";

// A viewer's reference is "link:<id>"; the id says nothing to a person.
const readableRef = (ref: string): string =>
  ref.startsWith("link:") ? "" : ref;

export type AuditActorFields = {
  type: string | null | undefined;
  name?: string | null;
  email?: string | null;
  ref?: string | null;
};

/**
 * The actor's name as the screen shows it: the stored name, then the stored
 * email, then (for keys, agents and system) the reference, then a fallback
 * for the type. An unknown actor is always "Unknown actor".
 */
export const auditActorLabel = (actor: AuditActorFields): string => {
  const type = normalizeAuditActorType(actor.type);
  if (type === "unknown") return FALLBACK_ACTOR_LABELS.unknown;
  const name = clean(actor.name);
  if (name) return name;
  const email = clean(actor.email);
  if (email) return email;
  if (type === "key" || type === "agent" || type === "system") {
    const ref = readableRef(clean(actor.ref));
    if (ref) return ref;
  }
  return FALLBACK_ACTOR_LABELS[type];
};

/** The actor type's short label, for example "Viewer". */
export const auditActorTypeLabel = (type: string | null | undefined): string =>
  AUDIT_ACTOR_TYPE_LABELS[normalizeAuditActorType(type)];
