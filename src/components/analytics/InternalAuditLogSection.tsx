"use client";

import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatDistanceToNow, isValid } from "date-fns";
import {
  ArrowClockwise,
  CaretDown,
  ChatCircle,
  FileText,
  FolderOpen,
  Funnel,
  Link as LinkIcon,
  Pulse,
  Shield,
  Trash,
  User,
  Users,
  X,
} from "@phosphor-icons/react";
import type {
  AuditLogActorFilter,
  AuditLogFilters,
} from "@dockosha/extension-api";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { paidFeatureSlotWrap } from "@/components/billing/PaidFeatureGate";
import {
  extensionAuditActionLabel,
  extensionAuditResourceKindLabel,
  type ExtensionAuditLabels,
} from "@/extensions/auditLabels";
import { ExtensionSlot, useExtensionAuditLabels } from "@/extensions/client";
import {
  auditActionLabel,
  auditResourceKindLabel,
  auditResourceLabel,
} from "@/lib/auditActions";
import {
  auditActorLabel,
  auditActorTypeLabel,
  normalizeAuditActorType,
} from "@/lib/auditActors";
import { cn } from "@/lib/utils";
import type {
  AuditLogEntry,
  AuditLogScreenScope,
} from "@/modules/audit-log/auditLogQueries";
import {
  useAuditLog,
  useAuditLogActors,
} from "@/modules/audit-log/useAuditLog";
import {
  ANY_TIME,
  AUDIT_TIME_PRESETS,
  actorFilterValue,
  auditActionsForScope,
  auditActorOptions,
  hasActiveFilters,
  resolveTimeRange,
  timeFilterForPreset,
  type AuditActorOption,
  type AuditTimeFilter,
  type AuditTimePreset,
} from "./auditLogFilters";

type InternalAuditLogSectionProps = {
  workspaceId: string;
  documentId?: string | null;
  dataRoomId?: string | null;
  /** The log of the whole workspace instead of one document or room. */
  wholeWorkspace?: boolean;
  className?: string;
};

// ---------------------------------------------------------------------------
// Names. An add-on's entries carry its own names, everything else Core's.

const actionLabel = (labels: ExtensionAuditLabels, action: string): string =>
  extensionAuditActionLabel(labels, action) ?? auditActionLabel(action);

const resourceKindLabel = (
  labels: ExtensionAuditLabels,
  kind: string | null,
): string | null =>
  extensionAuditResourceKindLabel(labels, kind) ?? auditResourceKindLabel(kind);

// ---------------------------------------------------------------------------
// Entry details. Everything comes from the row list_audit_events returned:
// action, resource, actor, document and room names come from the database,
// the remaining details from the snapshot saved with the entry. The screen
// looks nothing up itself.

type TriggerAuditMetadata = {
  table?: string;
  operation?: string;
  new?: unknown;
  old?: unknown;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const getTriggerMetadata = (metadata: unknown): TriggerAuditMetadata | null => {
  if (!isPlainObject(metadata)) return null;
  if (!("table" in metadata) && !("operation" in metadata)) return null;
  return metadata as TriggerAuditMetadata;
};

type Scalar = string | number | boolean | null;

const isScalar = (value: unknown): value is Scalar =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

const toScalarLabel = (value: Scalar): string => {
  if (value === null) return "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
};

const formatToggle = (value: Scalar): string => {
  if (typeof value !== "boolean") return toScalarLabel(value);
  return value ? "Enabled" : "Disabled";
};

const DATE_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
};

const formatMaybeDateTime = (value: Scalar): string => {
  if (!value) return "Never";
  if (typeof value !== "string") return toScalarLabel(value);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, DATE_TIME_FORMAT).format(parsed);
};

const formatEntryTime = (date: Date): string =>
  new Intl.DateTimeFormat(undefined, {
    ...DATE_TIME_FORMAT,
    second: "2-digit",
    timeZoneName: "short",
  }).format(date);

const getScalar = (obj: unknown, key: string): Scalar | undefined => {
  if (!isPlainObject(obj)) return undefined;
  const value = obj[key];
  if (!isScalar(value)) return undefined;
  return value;
};

const getString = (obj: unknown, key: string): string | null => {
  if (!isPlainObject(obj)) return null;
  const value = obj[key];
  return typeof value === "string" ? value : null;
};

const buildScalarDiff = (
  before: unknown,
  after: unknown,
): Array<{ key: string; from: Scalar; to: Scalar }> => {
  if (!isPlainObject(before) || !isPlainObject(after)) return [];
  const ignore = new Set([
    "updated_at",
    "created_at",
    "last_accessed_at",
    "workspace_id",
    "id",
  ]);

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes: Array<{ key: string; from: Scalar; to: Scalar }> = [];
  for (const key of keys) {
    if (ignore.has(key)) continue;
    // Empty values are left out of the saved rows.
    const fromVal = before[key] ?? null;
    const toVal = after[key] ?? null;
    if (!isScalar(fromVal) || !isScalar(toVal)) continue;
    if (fromVal === toVal) continue;
    changes.push({ key, from: fromVal, to: toVal });
  }

  return changes.sort((a, b) => a.key.localeCompare(b.key));
};

const getAreaLabel = (entry: AuditLogEntry): string => {
  const kind = entry.resource_kind;
  if (kind === "comment_thread" || kind === "comment") return "Comments";
  if (kind === "link") return "Link sharing";
  if (kind === "room_access") return "Access";
  if (kind === "folder") return "Folders";
  if (entry.resource_type.toLowerCase() === "data_room_documents") {
    return "Room contents";
  }
  if (kind === "document") return "Documents";
  if (kind === "data_room") return "Data rooms";
  return "Workspace";
};

const SAFE_LINK_FIELDS: Record<
  string,
  { label: string; format?: (value: Scalar) => string }
> = {
  name: { label: "Link name" },
  access: { label: "Access" },
  expires_at: { label: "Expiration", format: formatMaybeDateTime },
  can_download: { label: "Download", format: formatToggle },
  email_verification: { label: "Email verification", format: formatToggle },
  nda_gate: { label: "NDA gate", format: formatToggle },
  apply_watermark: { label: "Watermark", format: formatToggle },
  screenshot_protection: {
    label: "Screenshot protection",
    format: formatToggle,
  },
  open_once: { label: "Open once", format: formatToggle },
  email_notify: { label: "Email notifications", format: formatToggle },
  collect_email_for_analytics: {
    label: "Collect emails for analytics",
    format: formatToggle,
  },
};

type SafeDetail = { label: string; value: string };

// Who may open a link. The app saves one entry for a change of the whole list
// ("added" and "removed"), the add-on's services one entry for each person or
// group, with the event link_access_granted or link_access_revoked.

const viewerRuleLabel = (rule: unknown): string => {
  const who =
    getString(rule, "email") ?? getString(rule, "group_name") ?? "A group";
  if (getString(rule, "list") === "block") return `${who} (blocked)`;
  const target = getString(rule, "target_name");
  switch (getString(rule, "scope")) {
    case "room":
      return `${who} (whole room)`;
    case "folder":
      return target ? `${who} (folder ${target})` : `${who} (one folder)`;
    case "document":
      return target ? `${who} (file ${target})` : `${who} (one file)`;
    default:
      return who;
  }
};

const viewerRulesDetail = (
  label: string,
  rules: unknown,
  total: Scalar | undefined,
): SafeDetail[] => {
  if (!Array.isArray(rules) || rules.length === 0) return [];
  const names = rules.map(viewerRuleLabel).join(", ");
  const more = typeof total === "number" ? total - rules.length : 0;
  return [{ label, value: more > 0 ? `${names} and ${more} more` : names }];
};

const buildViewerRuleDetails = (entry: AuditLogEntry): SafeDetail[] => {
  const { metadata } = entry;
  if (!isPlainObject(metadata)) return [];
  switch (entry.event_type.toLowerCase()) {
    case "link_access_granted":
      return [{ label: "Added", value: viewerRuleLabel(metadata) }];
    case "link_access_revoked":
      return [{ label: "Removed", value: viewerRuleLabel(metadata) }];
    default:
      return [
        ...viewerRulesDetail(
          "Added",
          metadata.added,
          getScalar(metadata, "added_count"),
        ),
        ...viewerRulesDetail(
          "Removed",
          metadata.removed,
          getScalar(metadata, "removed_count"),
        ),
      ];
  }
};

/** Where a file or folder was moved from and to. "" is the top level. */
const buildMoveDetails = (entry: AuditLogEntry): SafeDetail[] =>
  (
    [
      ["From", "from_folder"],
      ["To", "to_folder"],
    ] as const
  ).flatMap(([label, key]) => {
    const name = getString(entry.metadata, key);
    return name === null ? [] : [{ label, value: name || "Top level" }];
  });

const buildSafeDetails = (
  entry: AuditLogEntry,
  scope: AuditLogScreenScope,
  labels: ExtensionAuditLabels,
): SafeDetail[] => {
  const details: SafeDetail[] = [];
  const triggerMetadata = getTriggerMetadata(entry.metadata);
  const operation = triggerMetadata?.operation
    ? String(triggerMetadata.operation).toLowerCase()
    : null;
  const table = triggerMetadata?.table ? String(triggerMetadata.table) : null;

  details.push({ label: "Action", value: actionLabel(labels, entry.action) });
  details.push({ label: "Area", value: getAreaLabel(entry) });

  const kindLabel = resourceKindLabel(labels, entry.resource_kind);
  const resourceName = auditResourceLabel(
    entry.resource_kind,
    entry.resource_name,
  );
  if (kindLabel && resourceName) {
    details.push({ label: kindLabel, value: resourceName });
  }

  // The document or room around the resource, when the scope does not
  // already say it.
  if (
    scope.kind !== "document" &&
    entry.document_id &&
    entry.resource_kind !== "document"
  ) {
    details.push({
      label: "Document",
      value: auditResourceLabel("document", entry.document_name),
    });
  }
  if (
    scope.kind !== "data_room" &&
    entry.data_room_id &&
    entry.resource_kind !== "data_room" &&
    entry.resource_kind !== "room_access"
  ) {
    details.push({
      label: "Data room",
      value: auditResourceLabel("data_room", entry.data_room_name),
    });
  }

  const actorType = normalizeAuditActorType(entry.actor_type);
  details.push({ label: "Actor type", value: auditActorTypeLabel(actorType) });
  const actorName = entry.actor_name?.trim() ?? "";
  const actorEmail = entry.actor_email?.trim() ?? "";
  if (actorType !== "unknown" && actorName && actorEmail) {
    details.push({ label: "Email", value: actorEmail });
  }
  const actorRef = entry.actor_ref?.trim() ?? "";
  if (
    (actorType === "key" || actorType === "agent" || actorType === "system") &&
    actorRef
  ) {
    details.push({ label: "Reference", value: actorRef });
  }

  const createdAt = new Date(entry.created_at);
  if (isValid(createdAt)) {
    details.push({ label: "Time", value: formatEntryTime(createdAt) });
  }

  if (
    entry.resource_kind === "comment_thread" ||
    entry.resource_kind === "comment"
  ) {
    const pageNumber = getScalar(entry.metadata, "page_number");
    if (typeof pageNumber === "number" && Number.isFinite(pageNumber)) {
      details.push({ label: "Page", value: String(pageNumber) });
    }

    const quote = getString(entry.metadata, "quote");
    if (quote) details.push({ label: "Quote", value: quote });

    const preview = getString(entry.metadata, "body_preview");
    if (preview) {
      details.push({
        label: entry.action === "comment_thread.replied" ? "Reply" : "Comment",
        value: preview,
      });
    }
  }

  if (entry.action === "document.moved" || entry.action === "folder.moved") {
    return [...details, ...buildMoveDetails(entry)];
  }
  if (entry.action === "link.viewers_changed") {
    return [...details, ...buildViewerRuleDetails(entry)];
  }

  // Link changes: safe diffs only (no raw column names).
  if (table === "links" && operation === "update") {
    const diff = buildScalarDiff(triggerMetadata?.old, triggerMetadata?.new);
    let hiddenCount = 0;
    for (const change of diff) {
      const safeField = SAFE_LINK_FIELDS[change.key];
      if (!safeField) {
        hiddenCount += 1;
        continue;
      }
      const formatter = safeField.format ?? toScalarLabel;
      details.push({
        label: safeField.label,
        value: `${formatter(change.from)} → ${formatter(change.to)}`,
      });
    }
    if (hiddenCount > 0) {
      details.push({ label: "Other changes", value: `${hiddenCount} hidden` });
    }
    return details;
  }

  if (table === "links" && (operation === "insert" || operation === "delete")) {
    const snapshot =
      operation === "insert" ? triggerMetadata?.new : triggerMetadata?.old;
    const access = getScalar(snapshot, "access");
    if (access) details.push({ label: "Access", value: toScalarLabel(access) });
    const expiresAt = getScalar(snapshot, "expires_at") ?? null;
    details.push({
      label: "Expiration",
      value: formatMaybeDateTime(expiresAt),
    });
    const canDownload = getScalar(snapshot, "can_download");
    if (typeof canDownload === "boolean") {
      details.push({ label: "Download", value: formatToggle(canDownload) });
    }
    const ndaGate = getScalar(snapshot, "nda_gate");
    if (typeof ndaGate === "boolean") {
      details.push({ label: "NDA gate", value: formatToggle(ndaGate) });
    }
  }

  return details;
};

const getEntryIcon = (entry: AuditLogEntry) => {
  const kind = entry.resource_kind;
  if (kind === "comment_thread" || kind === "comment") {
    return <ChatCircle aria-hidden className="h-4 w-4" />;
  }
  if (entry.action.endsWith(".deleted") || entry.action.endsWith(".revoked")) {
    return <Trash aria-hidden className="h-4 w-4" />;
  }
  if (kind === "data_room" || kind === "folder") {
    return <FolderOpen aria-hidden className="h-4 w-4" />;
  }
  if (kind === "link") return <LinkIcon aria-hidden className="h-4 w-4" />;
  if (kind === "document") return <FileText aria-hidden className="h-4 w-4" />;
  if (kind === "room_access") return <Users aria-hidden className="h-4 w-4" />;
  return <Pulse aria-hidden className="h-4 w-4" />;
};

// ---------------------------------------------------------------------------
// Filters

const ALL_ACTORS = "all";

type FilterBarProps = {
  scope: AuditLogScreenScope;
  labels: ExtensionAuditLabels;
  time: AuditTimeFilter;
  timeError: string | null;
  onTimePresetChange: (preset: AuditTimePreset) => void;
  onCustomDateChange: (field: "fromDate" | "toDate", value: string) => void;
  actions: readonly string[];
  onActionsChange: (actions: string[]) => void;
  actor: AuditLogActorFilter | null;
  onActorChange: (actor: AuditLogActorFilter | null) => void;
  actorOptions: readonly AuditActorOption[];
  actorsLoading: boolean;
  actorsError: string | null;
  filtersActive: boolean;
  onClearAll: () => void;
};

const AuditLogFilterBar: React.FC<FilterBarProps> = ({
  scope,
  labels,
  time,
  timeError,
  onTimePresetChange,
  onCustomDateChange,
  actions,
  onActionsChange,
  actor,
  onActorChange,
  actorOptions,
  actorsLoading,
  actorsError,
  filtersActive,
  onClearAll,
}) => {
  const baseId = useId();
  const timeLabelId = `${baseId}-time`;
  const actionLabelId = `${baseId}-action`;
  const actorLabelId = `${baseId}-actor`;
  const fromId = `${baseId}-from`;
  const toId = `${baseId}-to`;
  const timeErrorId = `${baseId}-time-error`;
  const actionOptions = auditActionsForScope(
    scope,
    Object.keys(labels.actions),
  );
  const selectedActions = new Set(actions);
  // Selected actions outside this scope's list stay visible and removable.
  const extraActions = actions.filter(
    (action) => !actionOptions.includes(action),
  );
  const actorValue = actor ? actorFilterValue(actor) : ALL_ACTORS;
  const actorKnown =
    actor === null ||
    actorOptions.some((option) => option.value === actorValue);

  const toggleAction = (action: string, checked: boolean) => {
    const next = new Set(actions);
    if (checked) next.add(action);
    else next.delete(action);
    onActionsChange(Array.from(next));
  };

  const actionSummary =
    actions.length === 0
      ? "All actions"
      : actions.length === 1
        ? actionLabel(labels, actions[0] ?? "")
        : `${actions.length} actions`;

  return (
    <div
      role="group"
      aria-label="Filter audit entries"
      className="space-y-3 rounded border border-border/60 bg-card/35 p-3"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] lg:items-end">
        <div className="min-w-0 space-y-1.5">
          <Label id={timeLabelId} className="text-xs text-muted-foreground">
            Time
          </Label>
          <Select
            value={time.preset}
            onValueChange={(value) =>
              onTimePresetChange(value as AuditTimePreset)
            }
          >
            <SelectTrigger aria-labelledby={timeLabelId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUDIT_TIME_PRESETS.map((preset) => (
                <SelectItem key={preset.value} value={preset.value}>
                  {preset.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="min-w-0 space-y-1.5">
          <Label id={actionLabelId} className="text-xs text-muted-foreground">
            Action
          </Label>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                aria-labelledby={`${actionLabelId} ${actionLabelId}-value`}
                className="w-full justify-between bg-card font-normal"
              >
                <span id={`${actionLabelId}-value`} className="truncate">
                  {actionSummary}
                </span>
                <CaretDown
                  aria-hidden
                  className="size-4 text-muted-foreground"
                />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="w-[min(20rem,calc(100vw-2rem))] p-0"
            >
              <fieldset className="max-h-72 space-y-1 overflow-y-auto p-2">
                <legend className="sr-only">Actions to show</legend>
                {[...actionOptions, ...extraActions].map((action) => {
                  const checkboxId = `${baseId}-action-${action}`;
                  return (
                    <div
                      key={action}
                      className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-primary/[0.04]"
                    >
                      <Checkbox
                        id={checkboxId}
                        checked={selectedActions.has(action)}
                        onCheckedChange={(checked) =>
                          toggleAction(action, checked === true)
                        }
                      />
                      <Label
                        htmlFor={checkboxId}
                        className="flex-1 cursor-pointer text-sm font-normal"
                      >
                        {actionLabel(labels, action)}
                      </Label>
                    </div>
                  );
                })}
              </fieldset>
              {actions.length > 0 ? (
                <div className="border-t border-border/60 p-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full"
                    onClick={() => onActionsChange([])}
                  >
                    Show all actions
                  </Button>
                </div>
              ) : null}
            </PopoverContent>
          </Popover>
        </div>

        <div className="min-w-0 space-y-1.5">
          <Label id={actorLabelId} className="text-xs text-muted-foreground">
            Actor
          </Label>
          <Select
            value={actorValue}
            disabled={actorsLoading && actor === null}
            onValueChange={(value) => {
              if (value === ALL_ACTORS) {
                onActorChange(null);
                return;
              }
              const option = actorOptions.find((item) => item.value === value);
              if (option) onActorChange(option.filter);
            }}
          >
            <SelectTrigger
              aria-labelledby={actorLabelId}
              aria-describedby={
                actorsError ? `${actorLabelId}-error` : undefined
              }
              className="w-full"
            >
              <SelectValue
                placeholder={actorsLoading ? "Loading actors…" : "All actors"}
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_ACTORS}>All actors</SelectItem>
              {!actorKnown && actor ? (
                <SelectItem value={actorValue}>
                  {auditActorLabel({
                    type: actor.type,
                    email: actor.email,
                    ref: actor.ref,
                  })}
                </SelectItem>
              ) : null}
              {actorOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {actorsError ? (
            <p
              id={`${actorLabelId}-error`}
              className="text-xs text-muted-foreground"
            >
              {actorsError} Use Refresh to try again.
            </p>
          ) : null}
        </div>

        <div className="flex items-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full sm:w-auto"
            disabled={!filtersActive}
            onClick={onClearAll}
          >
            <X aria-hidden className="size-4" />
            Clear filters
          </Button>
        </div>
      </div>

      {time.preset === "custom" ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:max-w-xl">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor={fromId} className="text-xs text-muted-foreground">
              From
            </Label>
            <Input
              id={fromId}
              type="date"
              value={time.fromDate}
              max={time.toDate || undefined}
              aria-invalid={timeError ? true : undefined}
              aria-describedby={timeError ? timeErrorId : undefined}
              onChange={(event) =>
                onCustomDateChange("fromDate", event.target.value)
              }
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor={toId} className="text-xs text-muted-foreground">
              To
            </Label>
            <Input
              id={toId}
              type="date"
              value={time.toDate}
              min={time.fromDate || undefined}
              aria-invalid={timeError ? true : undefined}
              aria-describedby={timeError ? timeErrorId : undefined}
              onChange={(event) =>
                onCustomDateChange("toDate", event.target.value)
              }
            />
          </div>
          {timeError ? (
            <p
              id={timeErrorId}
              role="alert"
              className="text-xs text-destructive sm:col-span-2"
            >
              {timeError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Screen

const InternalAuditLogSection: React.FC<InternalAuditLogSectionProps> = ({
  workspaceId,
  documentId,
  dataRoomId,
  wholeWorkspace = false,
  className,
}) => {
  const scope = useMemo<AuditLogScreenScope | null>(() => {
    if (wholeWorkspace) return { kind: "workspace" };
    if (documentId) {
      return { kind: "document", documentId, dataRoomId: dataRoomId ?? null };
    }
    if (dataRoomId) return { kind: "data_room", dataRoomId };
    return null;
  }, [dataRoomId, documentId, wholeWorkspace]);

  if (!scope) {
    return (
      <section className={cn("flex flex-col space-y-5", className)}>
        <EmptyState
          title="No audit log here"
          description="The audit log is shown for a document or a data room."
          icon={
            <Shield aria-hidden className="h-6 w-6 text-muted-foreground" />
          }
          compact
          className="py-8"
        />
      </section>
    );
  }

  return (
    <AuditLogForScope
      workspaceId={workspaceId}
      scope={scope}
      className={className}
    />
  );
};

const SCOPE_NOUNS: Record<AuditLogScreenScope["kind"], string> = {
  document: "document",
  data_room: "data room",
  workspace: "workspace",
};

type AuditLogForScopeProps = {
  workspaceId: string;
  scope: AuditLogScreenScope;
  className?: string;
};

const AuditLogForScope: React.FC<AuditLogForScopeProps> = ({
  workspaceId,
  scope,
  className,
}) => {
  const labels = useExtensionAuditLabels();
  const [time, setTime] = useState<AuditTimeFilter>(ANY_TIME);
  const [actions, setActions] = useState<string[]>([]);
  const [actor, setActor] = useState<AuditLogActorFilter | null>(null);

  // The last valid time range stays applied while a custom range is invalid.
  const [appliedTime, setAppliedTime] = useState<{
    from: string | null;
    to: string | null;
  }>({ from: null, to: null });
  const resolvedTime = resolveTimeRange(time);
  const timeError = resolvedTime.ok ? null : resolvedTime.message;
  const applyTime = useCallback((next: AuditTimeFilter) => {
    setTime(next);
    const resolved = resolveTimeRange(next);
    if (resolved.ok) setAppliedTime({ from: resolved.from, to: resolved.to });
  }, []);

  const filters = useMemo<AuditLogFilters>(
    () => ({
      from: appliedTime.from,
      to: appliedTime.to,
      actions,
      actor,
    }),
    [actions, actor, appliedTime.from, appliedTime.to],
  );
  const filtersActive = hasActiveFilters(time, actions, actor);

  const {
    entries,
    hasMore,
    isLoading,
    isLoadingMore,
    error,
    loadMoreError,
    reload,
    loadMore,
  } = useAuditLog({ workspaceId, scope, filters });
  const {
    actors,
    isLoading: actorsLoading,
    error: actorsError,
    reload: reloadActors,
  } = useAuditLogActors({ workspaceId, scope });

  const actorOptions = useMemo(() => auditActorOptions(actors), [actors]);

  // The slot's controls work on one document or room.
  const slotContext = useMemo(
    () => (scope.kind === "workspace" ? null : { workspaceId, scope, filters }),
    [filters, scope, workspaceId],
  );
  // A paid control in the slot (audit export) sits behind the paid-feature
  // gate: entitled owners see it, other owners the upgrade prompt.
  const slotWrap = useMemo(
    () => paidFeatureSlotWrap(workspaceId),
    [workspaceId],
  );

  const clearAll = useCallback(() => {
    applyTime(ANY_TIME);
    setActions([]);
    setActor(null);
  }, [applyTime]);

  const refresh = useCallback(() => {
    void reloadActors();
    if (
      time.preset === "24h" ||
      time.preset === "7d" ||
      time.preset === "30d"
    ) {
      // A relative range moves with the clock: the new start reloads the list.
      applyTime(timeFilterForPreset(time.preset, time));
      return;
    }
    void reload();
  }, [applyTime, reload, reloadActors, time]);

  // Keyboard users land on the first older entry after "Load older entries".
  const summaryRefs = useRef<Map<string, HTMLElement>>(new Map());
  const focusAfterLoad = useRef<number | null>(null);
  const handleLoadMore = useCallback(() => {
    focusAfterLoad.current = entries.length;
    void loadMore();
  }, [entries.length, loadMore]);
  useEffect(() => {
    if (focusAfterLoad.current === null || isLoadingMore) return;
    const index = focusAfterLoad.current;
    focusAfterLoad.current = null;
    const target = entries[index];
    if (!target) return;
    summaryRefs.current.get(target.id)?.focus();
  }, [entries, isLoadingMore]);

  const scopeNoun = SCOPE_NOUNS[scope.kind];
  const statusText = isLoading
    ? "Loading audit entries…"
    : error
      ? ""
      : entries.length === 0
        ? filtersActive
          ? "No entries match these filters."
          : "No audit entries yet."
        : `Showing ${entries.length} ${entries.length === 1 ? "entry" : "entries"}${hasMore ? "" : ", oldest reached"}.`;

  return (
    <section className={cn("flex flex-col space-y-5", className)}>
      <div className="flex flex-col gap-3 border-b border-border/60 pb-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h2 className="text-lg font-medium tracking-tight">
            Internal Audit Log
          </h2>
          <p className="text-sm text-muted-foreground">
            Owner-only record of who changed what in this {scopeNoun}.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {slotContext ? (
            <ExtensionSlot
              id="audit-log.actions"
              context={slotContext}
              wrap={slotWrap}
            />
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="inline-flex items-center gap-2"
            disabled={isLoading}
            onClick={refresh}
          >
            <ArrowClockwise
              className={cn(
                "h-4 w-4",
                isLoading
                  ? "animate-spin motion-reduce:animate-none"
                  : undefined,
              )}
              aria-hidden
            />
            Refresh
          </Button>
        </div>
      </div>

      <AuditLogFilterBar
        scope={scope}
        labels={labels}
        time={time}
        timeError={timeError}
        onTimePresetChange={(preset) =>
          applyTime(timeFilterForPreset(preset, time))
        }
        onCustomDateChange={(field, value) =>
          applyTime({ ...time, [field]: value })
        }
        actions={actions}
        onActionsChange={setActions}
        actor={actor}
        onActorChange={setActor}
        actorOptions={actorOptions}
        actorsLoading={actorsLoading}
        actorsError={actorsError}
        filtersActive={filtersActive}
        onClearAll={clearAll}
      />

      <p className="sr-only" role="status" aria-live="polite">
        {statusText}
      </p>

      <div className="min-w-0 flex-1" aria-busy={isLoading || isLoadingMore}>
        {isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 4 }).map((_, index) => (
              <div
                key={`audit-skeleton-${index}`}
                className="h-16 animate-pulse rounded bg-muted/50 motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : error ? (
          <InlineError
            title="Audit log unavailable"
            description={error}
            onRetry={() => void reload()}
          />
        ) : entries.length === 0 ? (
          filtersActive ? (
            <EmptyState
              title="No entries match these filters"
              description="Change or clear the filters to see more of the log."
              icon={
                <Funnel aria-hidden className="h-6 w-6 text-muted-foreground" />
              }
              actions={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={clearAll}
                >
                  Clear filters
                </Button>
              }
              compact
              className="py-8"
            />
          ) : (
            <EmptyState
              title="No audit events yet"
              description="Uploads, renames, moves, links, access changes and comments appear here."
              icon={
                <Shield aria-hidden className="h-6 w-6 text-muted-foreground" />
              }
              compact
              className="py-8"
            />
          )
        ) : (
          <div className="space-y-3">
            <ul className="space-y-2" aria-label="Audit entries">
              {entries.map((entry) => (
                <AuditLogEntryItem
                  key={entry.id}
                  entry={entry}
                  scope={scope}
                  labels={labels}
                  summaryRef={(element) => {
                    if (element) summaryRefs.current.set(entry.id, element);
                    else summaryRefs.current.delete(entry.id);
                  }}
                />
              ))}
            </ul>

            {loadMoreError ? (
              <InlineError
                title="Older entries unavailable"
                description={loadMoreError}
                onRetry={() => void loadMore()}
              />
            ) : null}

            <div className="flex flex-col items-center gap-2 pt-1 sm:flex-row sm:justify-between">
              <p className="text-xs text-muted-foreground">
                {`Showing ${entries.length} ${entries.length === 1 ? "entry" : "entries"}`}
                {hasMore ? "" : " · No older entries"}
              </p>
              {hasMore && !loadMoreError ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full sm:w-auto"
                  disabled={isLoadingMore}
                  onClick={handleLoadMore}
                >
                  {isLoadingMore ? (
                    <ArrowClockwise
                      aria-hidden
                      className="h-4 w-4 animate-spin motion-reduce:animate-none"
                    />
                  ) : null}
                  {isLoadingMore ? "Loading…" : "Load older entries"}
                </Button>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </section>
  );
};

type AuditLogEntryItemProps = {
  entry: AuditLogEntry;
  scope: AuditLogScreenScope;
  labels: ExtensionAuditLabels;
  summaryRef: (element: HTMLElement | null) => void;
};

const AuditLogEntryItem: React.FC<AuditLogEntryItemProps> = ({
  entry,
  scope,
  labels,
  summaryRef,
}) => {
  const details = useMemo(
    () => buildSafeDetails(entry, scope, labels),
    [entry, labels, scope],
  );
  const actorType = normalizeAuditActorType(entry.actor_type);
  const actor = auditActorLabel({
    type: actorType,
    name: entry.actor_name,
    email: entry.actor_email,
    ref: entry.actor_ref,
  });
  const action = actionLabel(labels, entry.action);
  const kindLabel = resourceKindLabel(labels, entry.resource_kind);
  const resourceLabel = auditResourceLabel(
    entry.resource_kind,
    entry.resource_name,
  );
  const createdAt = new Date(entry.created_at);
  const validTime = isValid(createdAt);
  const relative = validTime
    ? formatDistanceToNow(createdAt, { addSuffix: true })
    : "Recently";

  return (
    <li>
      <details className="group overflow-hidden rounded border border-border/65 bg-card/45 transition-colors open:border-primary/25 motion-reduce:transition-none">
        <summary
          ref={summaryRef}
          className="flex w-full cursor-pointer list-none flex-col gap-2 px-4 py-3 text-left transition-colors outline-none hover:bg-primary/[0.025] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring focus-visible:outline-solid focus-visible:ring-inset motion-reduce:transition-none sm:flex-row sm:items-center sm:justify-between sm:gap-4"
        >
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded border border-border/70 bg-muted/40 text-primary">
              {getEntryIcon(entry)}
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{action}</span>
                {kindLabel ? (
                  <Badge
                    variant="secondary"
                    className="text-[10px] font-normal"
                  >
                    {kindLabel}
                  </Badge>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
                <span className="flex min-w-0 items-center gap-1">
                  <User aria-hidden className="h-3 w-3 shrink-0" />
                  <span
                    className={cn(
                      "break-all",
                      actorType === "unknown"
                        ? "text-muted-foreground italic"
                        : "text-foreground",
                    )}
                  >
                    {actor}
                  </span>
                  {actorType !== "member" && actorType !== "unknown" ? (
                    <span className="rounded border border-border/70 px-1 text-[10px] tracking-wide uppercase">
                      {auditActorTypeLabel(actorType)}
                    </span>
                  ) : null}
                </span>
                {resourceLabel ? (
                  <>
                    <span aria-hidden>•</span>
                    <span className="font-medium break-all text-foreground">
                      {resourceLabel}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 pl-11 sm:justify-end sm:pl-0">
            {validTime ? (
              <time
                dateTime={entry.created_at}
                title={formatEntryTime(createdAt)}
                className="text-xs whitespace-nowrap text-muted-foreground"
              >
                {relative}
              </time>
            ) : (
              <span className="text-xs whitespace-nowrap text-muted-foreground">
                {relative}
              </span>
            )}
            <CaretDown
              aria-hidden
              className="h-4 w-4 text-muted-foreground transition-transform duration-200 group-open:rotate-180 motion-reduce:transition-none"
            />
          </div>
        </summary>
        <div className="border-t border-border/60 bg-muted/20 px-4 py-3">
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {details.map((item) => (
              <div key={`${entry.id}:${item.label}`} className="space-y-1">
                <dt className="text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
                  {item.label}
                </dt>
                <dd className="text-sm font-medium break-all text-foreground">
                  {item.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </li>
  );
};

export default InternalAuditLogSection;
