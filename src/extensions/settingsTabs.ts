import type { ExtensionSlotEntry } from "@dockosha/extension-api";

type SettingsTabEntry = ExtensionSlotEntry<"settings.tabs">;

/** Whether any tab waits for a feature's server switch. */
export const hasSwitchedSettingsTab = (
  entries: readonly SettingsTabEntry[],
): boolean => entries.some((entry) => entry.hiddenUntilEnabled !== undefined);

/**
 * The tabs to show: every entry but those whose feature is not among the ones
 * the server reports as installed and switched on.
 */
export const visibleSettingsTabEntries = (
  entries: readonly SettingsTabEntry[],
  enabledFeatures: readonly string[],
): readonly SettingsTabEntry[] =>
  entries.filter(
    (entry) =>
      entry.hiddenUntilEnabled === undefined ||
      enabledFeatures.includes(entry.hiddenUntilEnabled),
  );
