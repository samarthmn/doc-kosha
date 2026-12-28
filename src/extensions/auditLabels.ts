import type { ExtensionAuditAction } from "@dockosha/extension-api";

/**
 * Names of the add-on's audit entries, shared by the audit screen (browser)
 * and the text helpers an export uses (server).
 *
 * The database gives an add-on entry (one with `addon` in its metadata) the
 * action key `addon.<event type>` and the resource kind
 * `addon.<resource type>`, so neither can pass for one of Core's.
 */
export const EXTENSION_AUDIT_PREFIX = "addon.";

export type ExtensionAuditLabels = {
  /** By action key, for example `addon.report_exported`. */
  readonly actions: Readonly<Record<string, string>>;
  /** By resource kind, for example `addon.reports`. */
  readonly resourceKinds: Readonly<Record<string, string>>;
};

export const NO_EXTENSION_AUDIT_LABELS: ExtensionAuditLabels = {
  actions: {},
  resourceKinds: {},
};

export const buildExtensionAuditLabels = (
  auditActions: readonly ExtensionAuditAction[] | undefined,
): ExtensionAuditLabels => {
  if (!auditActions || auditActions.length === 0) {
    return NO_EXTENSION_AUDIT_LABELS;
  }
  return {
    actions: Object.fromEntries(
      auditActions.map((action) => [
        `${EXTENSION_AUDIT_PREFIX}${action.eventType}`,
        action.label,
      ]),
    ),
    resourceKinds: Object.fromEntries(
      auditActions.map((action) => [
        `${EXTENSION_AUDIT_PREFIX}${action.resourceType}`,
        action.resourceLabel,
      ]),
    ),
  };
};

const lookUp = (
  labels: Readonly<Record<string, string>>,
  key: string,
): string | null => {
  if (!key.startsWith(EXTENSION_AUDIT_PREFIX)) return null;
  if (Object.prototype.hasOwnProperty.call(labels, key)) return labels[key];
  // No name for it, for example because the add-on is no longer linked.
  const words = key
    .slice(EXTENSION_AUDIT_PREFIX.length)
    .replace(/[_.]+/g, " ")
    .trim();
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : null;
};

/** The text of an add-on's action key; null for one of Core's. */
export const extensionAuditActionLabel = (
  labels: ExtensionAuditLabels,
  action: string,
): string | null => lookUp(labels.actions, action);

/** The text of an add-on's resource kind; null for one of Core's. */
export const extensionAuditResourceKindLabel = (
  labels: ExtensionAuditLabels,
  kind: string | null | undefined,
): string | null => (kind ? lookUp(labels.resourceKinds, kind) : null);
