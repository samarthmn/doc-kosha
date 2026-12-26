/** What a slot entry says about when it is shown. */
type SwitchedEntry = { hiddenUntilEnabled?: string };

/** Whether any entry waits for a feature to be on in this workspace. */
export const hasSwitchedEntry = (entries: readonly SwitchedEntry[]): boolean =>
  entries.some((entry) => entry.hiddenUntilEnabled !== undefined);

/**
 * The entries to show: all but those whose feature is not among the ones the
 * server reports as installed and switched on for the workspace.
 */
export const visibleEntries = <Entry extends SwitchedEntry>(
  entries: readonly Entry[],
  enabledFeatures: readonly string[],
): readonly Entry[] =>
  entries.filter(
    (entry) =>
      entry.hiddenUntilEnabled === undefined ||
      enabledFeatures.includes(entry.hiddenUntilEnabled),
  );
