import type {
  AuditLogActorFilter,
  AuditLogFilters,
} from "@dockosha/extension-api";
import type { AuditActionKey } from "@/lib/auditActions";
import { auditActorLabel, auditActorTypeLabel } from "@/lib/auditActors";
import {
  actorFilterFor,
  type AuditLogActor,
  type AuditLogScreenScope,
} from "@/modules/audit-log/auditLogQueries";

// Filter state of the audit screen and how it turns into AuditLogFilters
// (the parameters of list_audit_events and the audit-log.actions slot).

export type AuditTimePreset = "any" | "24h" | "7d" | "30d" | "custom";

export const AUDIT_TIME_PRESETS: ReadonlyArray<{
  value: AuditTimePreset;
  label: string;
}> = [
  { value: "any", label: "Any time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom range" },
];

const PRESET_HOURS: Record<"24h" | "7d" | "30d", number> = {
  "24h": 24,
  "7d": 24 * 7,
  "30d": 24 * 30,
};

export type AuditTimeFilter = {
  preset: AuditTimePreset;
  /** For a preset: the start, fixed when the preset was chosen. */
  presetFrom: string | null;
  /** For a custom range: local calendar days, `YYYY-MM-DD`, inclusive. */
  fromDate: string;
  toDate: string;
};

export const ANY_TIME: AuditTimeFilter = {
  preset: "any",
  presetFrom: null,
  fromDate: "",
  toDate: "",
};

export const timeFilterForPreset = (
  preset: AuditTimePreset,
  previous: AuditTimeFilter,
  now: Date = new Date(),
): AuditTimeFilter => {
  if (preset === "any") return ANY_TIME;
  if (preset === "custom") {
    return { ...previous, preset: "custom", presetFrom: null };
  }
  const from = new Date(now.getTime() - PRESET_HOURS[preset] * 3_600_000);
  return { ...previous, preset, presetFrom: from.toISOString() };
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Local midnight at the start of a `YYYY-MM-DD` day, plus `addDays`. */
const startOfLocalDay = (value: string, addDays = 0): Date | null => {
  const match = DATE_PATTERN.exec(value);
  if (!match) return null;
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + addDays,
  );
  return Number.isNaN(date.getTime()) ? null : date;
};

export type ResolvedTimeRange =
  | { ok: true; from: string | null; to: string | null }
  | { ok: false; message: string };

/** The time filter as an inclusive start and an exclusive end. */
export const resolveTimeRange = (time: AuditTimeFilter): ResolvedTimeRange => {
  if (time.preset === "any") return { ok: true, from: null, to: null };
  if (time.preset !== "custom") {
    return { ok: true, from: time.presetFrom, to: null };
  }
  const from = time.fromDate ? startOfLocalDay(time.fromDate) : null;
  const to = time.toDate ? startOfLocalDay(time.toDate, 1) : null;
  if (time.fromDate && !from) {
    return { ok: false, message: "Enter a valid start date." };
  }
  if (time.toDate && !to) {
    return { ok: false, message: "Enter a valid end date." };
  }
  if (from && to && from.getTime() >= to.getTime()) {
    return {
      ok: false,
      message: "The end date must be on or after the start date.",
    };
  }
  return {
    ok: true,
    from: from ? from.toISOString() : null,
    to: to ? to.toISOString() : null,
  };
};

export const NO_FILTERS: AuditLogFilters = {
  from: null,
  to: null,
  actions: [],
  actor: null,
};

export const hasActiveFilters = (
  time: AuditTimeFilter,
  actions: readonly string[],
  actor: AuditLogActorFilter | null,
): boolean => time.preset !== "any" || actions.length > 0 || actor !== null;

// Actions the audit log lists (audit_event_is_listed) for each scope. Folder,
// room and room-access entries carry no document, so a document's log never
// has them. The whole workspace has the same actions as a room; library
// folders are folders too.
const DOCUMENT_ACTIONS: readonly AuditActionKey[] = [
  "document.uploaded",
  "document.renamed",
  "document.moved",
  "document.replaced",
  "document.redacted",
  "document.restored",
  "document.deleted",
  "link.created",
  "link.updated",
  "link.viewers_changed",
  "link.deleted",
  "comment_thread.created",
  "comment_thread.replied",
  "comment_thread.resolved",
  "comment_thread.reopened",
];

const DATA_ROOM_ACTIONS: readonly AuditActionKey[] = [
  "data_room.created",
  "data_room.updated",
  "document.uploaded",
  "document.renamed",
  "document.moved",
  "document.replaced",
  "document.redacted",
  "document.restored",
  "document.deleted",
  "folder.created",
  "folder.renamed",
  "folder.moved",
  "folder.deleted",
  "link.created",
  "link.updated",
  "link.viewers_changed",
  "link.deleted",
  "room_access.granted",
  "room_access.revoked",
  "comment_thread.created",
  "comment_thread.replied",
  "comment_thread.resolved",
  "comment_thread.reopened",
];

/**
 * The action filter's options. `addonActions` are the action keys of the
 * linked add-on, which come after Core's.
 */
export const auditActionsForScope = (
  scope: AuditLogScreenScope,
  addonActions: readonly string[] = [],
): readonly string[] => [
  ...(scope.kind === "document" ? DOCUMENT_ACTIONS : DATA_ROOM_ACTIONS),
  ...addonActions,
];

/** A Select value for an actor filter (Radix needs a string). */
export const actorFilterValue = (actor: AuditLogActorFilter): string =>
  JSON.stringify([actor.type, actor.userId, actor.ref, actor.email]);

export type AuditActorOption = {
  value: string;
  filter: AuditLogActorFilter;
  label: string;
};

/** The id part of a reference: `key:<id>` gives `<id>`. */
const referenceId = (ref: string): string => ref.slice(ref.indexOf(":") + 1);

const SHORT_REFERENCE_LENGTH = 8;

/**
 * The actor filter's options, for example "Contract sync (API key)". Keys that
 * share a name also show the start of their reference, which the details of
 * each entry show in full: "Contract sync (API key, 3f2a9c1e)".
 */
export const auditActorOptions = (
  actors: readonly AuditLogActor[],
): AuditActorOption[] => {
  const named = actors.map((actor) => ({
    actor,
    name: auditActorLabel({
      type: actor.actor_type,
      name: actor.actor_name,
      email: actor.actor_email,
      ref: actor.actor_ref,
    }),
    id: referenceId(actor.actor_ref?.trim() ?? ""),
  }));
  return named.map(({ actor, name, id }) => {
    const filter = actorFilterFor(actor);
    const typeLabel = auditActorTypeLabel(actor.actor_type);
    let label =
      actor.actor_type === "unknown" ? name : `${name} (${typeLabel})`;
    if (actor.actor_type === "key" && id) {
      const sameName = named.filter(
        (other) => other.actor.actor_type === "key" && other.name === name,
      );
      if (sameName.length > 1) {
        const short = id.slice(0, SHORT_REFERENCE_LENGTH);
        const shortIsUnique =
          sameName.filter((other) => other.id.startsWith(short)).length === 1;
        label = `${name} (${typeLabel}, ${shortIsUnique ? short : id})`;
      }
    }
    return { value: actorFilterValue(filter), filter, label };
  });
};
