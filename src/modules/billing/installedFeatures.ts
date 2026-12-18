// Server-side: which paid features have their add-on installed in this build.
// The standalone app installs none. The add-on registry (src/extensions/server.ts,
// installedExtensionFeatures) is wired in here at integration; until then the
// answer is the standalone one, so no paid control is ever offered without
// the code that serves it.
export const installedPaidFeatures = (): readonly string[] => [];

export const isPaidFeatureInstalled = (feature: string): boolean =>
  installedPaidFeatures().includes(feature);
