"use client";

import * as premiumClient from "@dockosha/premium/client";
import type {
  ClientExtensionManifest,
  ClientExtensionScreen,
  ExtensionSlotContexts,
  ExtensionSlotEntry,
  ExtensionSlotId,
  ExtensionViewerLanguage,
} from "@dockosha/extension-api";
import {
  Component,
  Fragment,
  useMemo,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from "react";
import { EmptyState } from "@/components/ui/empty-state";
import { useInstalledPaidFeatures } from "@/hooks/useInstalledPaidFeatures";
import { useGlobalStore } from "@/providers/globalStoreProvider";
import {
  buildExtensionAuditLabels,
  type ExtensionAuditLabels,
} from "./auditLabels";
import { extensionApp } from "./panel/app";
import { hasSwitchedEntry, visibleEntries } from "./slotVisibility";
import { readManifestExport, validateClientManifest } from "./validate";

/**
 * The app's browser side of the add-on seam. Without an add-on,
 * `@dockosha/premium/client` is the empty stub in `src/extensions/none/`, so
 * every slot renders nothing and no screen exists. An invalid or incompatible
 * manifest is logged once and treated as no add-on; a malformed entry of a
 * later version's slot is logged once and left out.
 */

const NO_SCREENS: readonly ClientExtensionScreen[] = [];
const NO_MESSAGES: Readonly<Record<string, string>> = {};

let loaded: { manifest: ClientExtensionManifest | null } | null = null;

const load = (): ClientExtensionManifest | null => {
  let candidate: unknown;
  try {
    candidate = readManifestExport(premiumClient);
  } catch (error) {
    console.error("[extensions] the add-on's client entry failed", error);
    return null;
  }
  if (candidate === null || candidate === undefined) return null;
  const result = validateClientManifest(candidate);
  if (!result.ok) {
    console.error(
      `[extensions] ignoring the linked add-on: ${result.reason}. The app runs without it.`,
    );
    return null;
  }
  for (const warning of result.warnings) {
    console.warn(
      `[extensions] dropped part of add-on ${result.manifest.id}: ${warning}`,
    );
  }
  return result.manifest;
};

/** The linked add-on's client manifest, or null when none is usable. */
export const getClientExtension = (): ClientExtensionManifest | null => {
  if (loaded === null) loaded = { manifest: load() };
  return loaded.manifest;
};

type BoundaryProps = {
  label: string;
  fallback: ReactNode;
  children: ReactNode;
};

/** Keeps a failing add-on component from taking the screen down with it. */
export class ExtensionErrorBoundary extends Component<
  BoundaryProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      `[extensions] ${this.props.label} failed`,
      error,
      info.componentStack,
    );
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** A slot's entries in order: none, one, or (version 2) a list. */
export const getExtensionSlotEntries = <Id extends ExtensionSlotId>(
  id: Id,
): readonly ExtensionSlotEntry<Id>[] => {
  const value = getClientExtension()?.slots?.[id] as
    ExtensionSlotEntry<Id> | readonly ExtensionSlotEntry<Id>[] | undefined;
  if (!value) return [];
  return Array.isArray(value) ? value : [value as ExtensionSlotEntry<Id>];
};

/** A slot's entries, for a host screen that lays them out itself (tabs). */
export const useExtensionSlotEntries = <Id extends ExtensionSlotId>(
  id: Id,
): readonly ExtensionSlotEntry<Id>[] =>
  useMemo(() => getExtensionSlotEntries(id), [id]);

/**
 * A slot's entries that show in this workspace. An entry that waits for a
 * feature (`hiddenUntilEnabled`, `hiddenUntilAllowed`) is left out until the
 * server says that the feature is there; only such an entry asks the server.
 */
export const useVisibleExtensionSlotEntries = <Id extends ExtensionSlotId>(
  id: Id,
  workspaceId: string | null | undefined,
): readonly ExtensionSlotEntry<Id>[] => {
  const entries = useMemo(() => getExtensionSlotEntries(id), [id]);
  const features = useInstalledPaidFeatures(
    hasSwitchedEntry(entries) ? workspaceId : null,
  );
  return useMemo(() => visibleEntries(entries, features), [entries, features]);
};

type ExtensionSlotEntryViewProps<Id extends ExtensionSlotId> = {
  id: Id;
  entry: ExtensionSlotEntry<Id>;
  context: ExtensionSlotContexts[Id];
};

/**
 * One slot entry inside its own error boundary: a failing entry renders
 * nothing and leaves the screen and the other entries alone.
 */
export function ExtensionSlotEntryView<Id extends ExtensionSlotId>({
  id,
  entry,
  context,
}: ExtensionSlotEntryViewProps<Id>) {
  const SlotComponent = entry.component;
  const label = entry.id ? `slot ${id} (${entry.id})` : `slot ${id}`;
  return (
    <ExtensionErrorBoundary label={label} fallback={null}>
      <SlotComponent context={context} app={extensionApp} />
    </ExtensionErrorBoundary>
  );
}

type ExtensionSlotElementProps<Id extends ExtensionSlotId> = {
  id: Id;
  context: ExtensionSlotContexts[Id];
  /**
   * Lets the host screen wrap the add-on's control, for example in the paid
   * feature gate for `feature`. Called once per entry, only when the add-on
   * fills the slot.
   */
  wrap?: (
    element: ReactElement,
    entry: { feature?: string; id?: string; label?: string },
  ) => ReactNode;
};

type ExtensionSlotEntriesProps<Id extends ExtensionSlotId> =
  ExtensionSlotElementProps<Id> & {
    entries: readonly ExtensionSlotEntry<Id>[];
  };

/** The given entries of a slot in order, for a host that chose them itself. */
export function ExtensionSlotEntries<Id extends ExtensionSlotId>({
  id,
  entries,
  context,
  wrap,
}: ExtensionSlotEntriesProps<Id>) {
  if (entries.length === 0) return null;
  const rendered = entries.map((entry, index) => {
    const element = (
      <ExtensionSlotEntryView id={id} entry={entry} context={context} />
    );
    return {
      key: entry.id ?? String(index),
      node: wrap
        ? wrap(element, {
            feature: entry.feature,
            id: entry.id,
            label: entry.label,
          })
        : element,
    };
  });
  if (rendered.length === 1) return <>{rendered[0].node}</>;
  return (
    <>
      {rendered.map(({ key, node }) => (
        <Fragment key={key}>{node}</Fragment>
      ))}
    </>
  );
}

/**
 * A place in an existing screen where the add-on may put controls, rendered
 * in order. Renders nothing without an add-on, or while every entry waits
 * for its feature, so the screen never shows an empty button.
 */
export function ExtensionSlot<Id extends ExtensionSlotId>(
  props: ExtensionSlotElementProps<Id>,
) {
  const entries = useVisibleExtensionSlotEntries(
    props.id,
    props.context.workspaceId,
  );
  return <ExtensionSlotEntries {...props} entries={entries} />;
}

let auditLabels: ExtensionAuditLabels | null = null;

/** Names of the add-on's own audit entries; empty without an add-on. */
export const useExtensionAuditLabels = (): ExtensionAuditLabels =>
  (auditLabels ??= buildExtensionAuditLabels(
    getClientExtension()?.auditActions,
  ));

/** Screen components from the add-on's client entry. */
export const useExtensionScreens = (): readonly ClientExtensionScreen[] =>
  getClientExtension()?.screens ?? NO_SCREENS;

export const findExtensionScreen = (
  screenId: string,
): ClientExtensionScreen | undefined =>
  (getClientExtension()?.screens ?? NO_SCREENS).find(
    (screen) => screen.id === screenId,
  );

/** The add-on's viewer text in one language; empty without an add-on. */
export const useExtensionViewerMessages = (
  language: ExtensionViewerLanguage,
): Readonly<Record<string, string>> =>
  getClientExtension()?.viewerMessages?.[language] ?? NO_MESSAGES;

type ExtensionScreenOutletProps = {
  screenId: string;
  path: readonly string[];
  params: Readonly<Record<string, string>>;
};

/**
 * Renders the add-on screen the server matched for /x/<path>. The server
 * answers 404 for unknown paths; this only covers a client entry that lacks
 * the screen, or a screen that fails while rendering.
 */
export function ExtensionScreenOutlet({
  screenId,
  path,
  params,
}: ExtensionScreenOutletProps) {
  const workspaceId = useGlobalStore((store) => store.currentWorkspaceId);
  const screen = findExtensionScreen(screenId);
  if (!screen) {
    return (
      <EmptyState
        title="This page is not available"
        description="The add-on that provides it is not fully installed."
      />
    );
  }
  const Screen = screen.component;
  return (
    <ExtensionErrorBoundary
      label={`screen ${screenId}`}
      fallback={
        <EmptyState
          title="This page could not be shown"
          description="Reload the page to try again."
        />
      }
    >
      <Screen
        path={path}
        params={params}
        workspaceId={workspaceId}
        app={extensionApp}
      />
    </ExtensionErrorBoundary>
  );
}
