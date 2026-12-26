// Display text for the action and resource that the database returns for each
// audit entry (audit_event_action / audit_event_resource in
// supabase/migrations/20261218100100_audit_actor.sql, extended in
// 20261223100000_audit_file_and_room_changes.sql and
// 20261227100500_audit_log_complete.sql). The audit screen and the export both
// use these, so their cells carry the same text. An add-on's own actions
// ("addon.…") get their text from src/extensions/auditLabels.ts.

export const AUDIT_RESOURCE_KINDS = [
  "document",
  "folder",
  "data_room",
  "link",
  "room_access",
  "comment_thread",
  "comment",
] as const;

export type AuditResourceKind = (typeof AUDIT_RESOURCE_KINDS)[number];

/** Every action key audit_event_action returns for the audit allowlist. */
export const AUDIT_ACTION_LABELS = {
  "document.uploaded": "Uploaded document",
  "document.renamed": "Renamed document",
  "document.moved": "Moved document",
  "document.replaced": "Replaced document file",
  "document.redacted": "Redacted document",
  "document.restored": "Restored document version",
  "document.deleted": "Deleted document",
  "document.viewed": "Viewed document",
  "document.downloaded": "Downloaded document",
  "data_room.created": "Created data room",
  "data_room.updated": "Updated data room",
  "data_room.opened": "Opened data room",
  "data_room.zip_downloaded": "Downloaded data room ZIP",
  "folder.created": "Created folder",
  "folder.renamed": "Renamed folder",
  "folder.moved": "Moved folder",
  "folder.deleted": "Deleted folder",
  "link.created": "Created link",
  "link.updated": "Updated link",
  "link.viewers_changed": "Changed link viewers",
  "link.deleted": "Deleted link",
  "room_access.granted": "Granted access",
  "room_access.revoked": "Revoked access",
  "comment_thread.created": "Created comment thread",
  "comment_thread.replied": "Replied to comment thread",
  "comment_thread.resolved": "Resolved comment thread",
  "comment_thread.reopened": "Reopened comment thread",
} as const satisfies Record<string, string>;

export type AuditActionKey = keyof typeof AUDIT_ACTION_LABELS;

const GENERIC_VERBS: Record<string, string> = {
  created: "Created",
  updated: "Updated",
  deleted: "Deleted",
};

const isKnownAction = (action: string): action is AuditActionKey =>
  Object.prototype.hasOwnProperty.call(AUDIT_ACTION_LABELS, action);

/**
 * Label for an action key. Keys outside the list follow the screen's old
 * generic rule: `<subject>.created|updated|deleted` reads "Created <subject>",
 * anything else reads "<resource> <event>".
 */
export const auditActionLabel = (action: string): string => {
  if (isKnownAction(action)) return AUDIT_ACTION_LABELS[action];
  const dot = action.indexOf(".");
  if (dot < 0) return action.replace(/_/g, " ");
  const subject = action.slice(0, dot).replace(/_/g, " ");
  const verb = action.slice(dot + 1);
  const genericVerb = GENERIC_VERBS[verb];
  if (genericVerb) return subject ? `${genericVerb} ${subject}` : genericVerb;
  return `${subject} ${verb.replace(/_/g, " ")}`;
};

export const AUDIT_RESOURCE_KIND_LABELS: Record<AuditResourceKind, string> = {
  document: "Document",
  folder: "Folder",
  data_room: "Data room",
  link: "Link",
  room_access: "Room access",
  comment_thread: "Comment thread",
  comment: "Comment",
};

// Room access is named after its room, so a gone room reads "Deleted data room".
const DELETED_RESOURCE_LABELS: Record<AuditResourceKind, string> = {
  document: "Deleted document",
  folder: "Deleted folder",
  data_room: "Deleted data room",
  link: "Deleted link",
  room_access: "Deleted data room",
  comment_thread: "Deleted comment thread",
  comment: "Deleted comment",
};

const isResourceKind = (kind: string): kind is AuditResourceKind =>
  (AUDIT_RESOURCE_KINDS as readonly string[]).includes(kind);

/** Text for a resource kind, for example "Data room"; null for an unknown kind. */
export const auditResourceKindLabel = (
  kind: string | null | undefined,
): string | null =>
  kind && isResourceKind(kind) ? AUDIT_RESOURCE_KIND_LABELS[kind] : null;

/**
 * Text for the affected resource: its name, or "Deleted <kind>" when the
 * database returned no name. Never a guess. Empty for entries without a kind.
 */
export const auditResourceLabel = (
  kind: string | null | undefined,
  name: string | null | undefined,
): string => {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed) return trimmed;
  if (kind && isResourceKind(kind)) return DELETED_RESOURCE_LABELS[kind];
  return "";
};
