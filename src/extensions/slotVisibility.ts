/** What a slot entry says about when it is shown. */
type SwitchedEntry = {
  hiddenUntilEnabled?: string;
  hiddenUntilAllowed?: string;
};

/** The paid features of a workspace, as the server reports them. */
type FeatureLists = {
  /** Installed and switched on. */
  installed: readonly string[];
  /** Installed, switched on and in the workspace's plan. */
  allowed: readonly string[];
};

/** Whether any entry waits for a feature in this workspace. */
export const hasSwitchedEntry = (entries: readonly SwitchedEntry[]): boolean =>
  entries.some(
    (entry) =>
      entry.hiddenUntilEnabled !== undefined ||
      entry.hiddenUntilAllowed !== undefined,
  );

/** The entries to show: all but those whose feature is not there yet. */
export const visibleEntries = <Entry extends SwitchedEntry>(
  entries: readonly Entry[],
  { installed, allowed }: FeatureLists,
): readonly Entry[] =>
  entries.filter(
    ({ hiddenUntilEnabled, hiddenUntilAllowed }) =>
      (hiddenUntilEnabled === undefined ||
        installed.includes(hiddenUntilEnabled)) &&
      (hiddenUntilAllowed === undefined ||
        allowed.includes(hiddenUntilAllowed)),
  );
