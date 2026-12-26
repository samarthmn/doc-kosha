"use client";

import {
  useCallback,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { Info } from "@phosphor-icons/react";
import { UpgradePrompt } from "@/components/billing/UpgradePrompt";
import { useWorkspaceFeature } from "@/hooks/useWorkspaceFeature";
import { cn } from "@/lib/utils";
import {
  isPaidFeature,
  PAID_FEATURES,
  type PaidFeature,
} from "@/modules/billing/features";

// The one paid-feature control. It shows the paid control only when the
// server says the feature is installed and switched on, the caller owns the
// workspace and the workspace's subscription includes the feature. The
// browser decides nothing about access here: the paid action re-checks on the
// server every time.

export type PaidFeatureGateView =
  /** Render nothing: loading, error, or the add-on is not installed. */
  | "hidden"
  /**
   * The feature is switched off on this server, or not open to this
   * workspace: a plain note for everyone, no upgrade action (a plan change
   * would not turn it on).
   */
  | "disabled"
  /** Entitled owner: render the paid control. */
  | "content"
  /** Owner without the plan: the upgrade prompt. */
  | "upgrade"
  /** Not the owner: the owner-only note, no upgrade action. */
  | "owner-only";

export type PaidFeatureGateState = {
  entitled: boolean;
  installed: boolean;
  /**
   * The feature's server switch is on for this workspace (features without a
   * switch: true).
   */
  enabled: boolean;
  isOwner: boolean;
  isLoading: boolean;
  error: string | null;
};

/**
 * Which view the gate shows. Loading shows nothing (no flash of the prompt)
 * and an error fails closed (no prompt and no control). Without the add-on
 * there is nothing to offer, so nothing is shown and nothing is claimed. A
 * feature switched off for the workspace is unavailable to all its members,
 * whatever the plan, so it shows a plain note instead of the control or an
 * upgrade prompt.
 */
export const paidFeatureGateView = (
  state: PaidFeatureGateState,
): PaidFeatureGateView => {
  if (state.isLoading || state.error !== null) return "hidden";
  if (!state.installed) return "hidden";
  if (!state.enabled) return "disabled";
  if (!state.isOwner) return "owner-only";
  return state.entitled ? "content" : "upgrade";
};

/**
 * The note shown when a feature is switched off for the workspace. It says
 * nothing about other workspaces, because a switch can be on for some of them.
 */
export const paidFeatureDisabledText = (feature: PaidFeature): string =>
  `${PAID_FEATURES[feature].name} is turned off right now, so it is not available in this workspace. Changing your plan does not change this.`;

// "Not now" lasts for the browser tab's session, per workspace and feature.
const DISMISS_KEY_PREFIX = "dockosha:upgrade-prompt-dismissed";
const dismissListeners = new Set<() => void>();

const subscribeToDismissals = (listener: () => void) => {
  dismissListeners.add(listener);
  return () => {
    dismissListeners.delete(listener);
  };
};

const readDismissed = (key: string | null): boolean => {
  if (!key) return false;
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

const writeDismissed = (key: string): void => {
  try {
    window.sessionStorage.setItem(key, "1");
  } catch {
    // Storage unavailable: the dismissal still holds for this mount.
  }
  for (const listener of dismissListeners) listener();
};

type PaidFeatureGateProps = {
  workspaceId: string | null | undefined;
  feature: PaidFeature;
  /** The paid control, shown only to an entitled owner. */
  children: ReactNode;
  /**
   * Called after "Not now" removes the prompt, so the host screen can move
   * focus to a sensible place.
   */
  onDismiss?: () => void;
  className?: string;
};

export function PaidFeatureGate({
  workspaceId,
  feature,
  children,
  onDismiss,
  className,
}: PaidFeatureGateProps) {
  const access = useWorkspaceFeature(workspaceId, feature);
  const dismissKey = workspaceId
    ? `${DISMISS_KEY_PREFIX}:${workspaceId}:${feature}`
    : null;
  const storedDismissed = useSyncExternalStore(
    subscribeToDismissals,
    () => readDismissed(dismissKey),
    () => false,
  );
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const dismissed =
    storedDismissed || (dismissKey !== null && dismissedKey === dismissKey);

  const handleDismiss = useCallback(() => {
    if (dismissKey) {
      setDismissedKey(dismissKey);
      writeDismissed(dismissKey);
    }
    onDismiss?.();
  }, [dismissKey, onDismiss]);

  const view = paidFeatureGateView(access);

  switch (view) {
    case "content":
      return <>{children}</>;
    case "upgrade":
      return dismissed ? null : (
        <UpgradePrompt
          feature={feature}
          audience="owner"
          onDismiss={handleDismiss}
          className={className}
        />
      );
    case "owner-only":
      return (
        <UpgradePrompt
          feature={feature}
          audience="member"
          className={className}
        />
      );
    case "disabled":
      return (
        <div
          role="note"
          className={cn(
            "flex min-w-0 items-start gap-2.5 rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground",
            className,
          )}
        >
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p className="min-w-0 leading-relaxed break-words">
            {paidFeatureDisabledText(feature)}
          </p>
        </div>
      );
    case "hidden":
      return null;
  }
}

/**
 * A `wrap` for `<ExtensionSlot>`: puts an add-on control that declares a paid
 * feature behind the gate. A control with no feature is shown as it is; one
 * naming a feature the app does not know is not shown.
 */
export const paidFeatureSlotWrap =
  (workspaceId: string | null | undefined) =>
  (element: ReactElement, entry: { feature?: string }): ReactNode => {
    if (entry.feature === undefined) return element;
    if (!isPaidFeature(entry.feature)) return null;
    return (
      <PaidFeatureGate workspaceId={workspaceId} feature={entry.feature}>
        {element}
      </PaidFeatureGate>
    );
  };
