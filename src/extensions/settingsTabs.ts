import type { ExtensionSlotEntry } from "@dockosha/extension-api";
import { hasSwitchedEntry, visibleEntries } from "./slotVisibility";

type SettingsTabEntry = ExtensionSlotEntry<"settings.tabs">;

/** Whether any tab waits for a feature in this workspace. */
export const hasSwitchedSettingsTab = (
  entries: readonly SettingsTabEntry[],
): boolean => hasSwitchedEntry(entries);

/** The tabs to show; see `visibleEntries`. */
export const visibleSettingsTabEntries = (
  entries: readonly SettingsTabEntry[],
  features: Parameters<typeof visibleEntries>[1],
): readonly SettingsTabEntry[] => visibleEntries(entries, features);
