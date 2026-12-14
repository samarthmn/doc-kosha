import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// The same four packages and marker as scripts/local-engine.mjs. Playwright
// loads specs as CommonJS and cannot import that script (it uses
// import.meta), so tests/unit/e2e-engine-build.test.ts keeps these equal.
export const ENGINE_PACKAGE_NAMES = [
  "@samarthmn/doc-yantra-fonts",
  "@samarthmn/doc-yantra",
  "@samarthmn/doc-yantra-office",
  "@samarthmn/dockosha-provider-docyantra",
] as const;
export const LOCAL_ENGINE_MARKER_FILE = ".dockosha-local-engine.json";

/**
 * The newest engine release that cannot open the Sprint 2 engine test files.
 * The Sprint 2 engine work reaches npmjs.com in the owner's next release;
 * until the app moves to it, only the local build (`pnpm engine:local`) can.
 */
export const LAST_RELEASE_WITHOUT_SPRINT_2_ENGINE = "0.0.28";

export type InstalledEnginePackage =
  | { state: "release"; version: string }
  | { state: "local"; commit: string; version: string };

const parseVersion = (version: string): number[] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? match.slice(1).map(Number) : null;
};

const isAtOrBefore = (version: string, limit: string): boolean | null => {
  const left = parseVersion(version);
  const right = parseVersion(limit);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a < b;
  }
  return true;
};

/**
 * Why the Sprint 2 engine spec cannot run on this engine, or null when it
 * must run. Any package from a release at or before 0.0.28 skips; a local
 * build or a later release runs. A version it cannot read runs, so a real
 * failure is never hidden behind the skip.
 */
export const sprint2EngineSkipReason = (
  packages: readonly InstalledEnginePackage[],
): string | null => {
  const old = packages.find(
    (entry) =>
      entry.state === "release" &&
      isAtOrBefore(entry.version, LAST_RELEASE_WITHOUT_SPRINT_2_ENGINE) ===
        true,
  );
  if (!old) return null;
  return (
    `The installed engine is release ${old.version}, which cannot open the ` +
    `Sprint 2 engine test files. Run \`pnpm engine:local\` to test the ` +
    `Sprint 2 engine build here, or move the app to the release that ` +
    `includes it.`
  );
};

/**
 * The four engine packages as installed in this checkout's node_modules. A
 * folder with the local-engine marker is a local build (`pnpm engine:local`);
 * one without it is the release.
 */
export const readInstalledEngine = (
  appRoot: string = process.cwd(),
): InstalledEnginePackage[] =>
  ENGINE_PACKAGE_NAMES.map((name) => {
    const directory = path.join(appRoot, "node_modules", name);
    const { version } = JSON.parse(
      readFileSync(path.join(directory, "package.json"), "utf8"),
    ) as { version: string };
    const markerPath = path.join(directory, LOCAL_ENGINE_MARKER_FILE);
    if (!existsSync(markerPath)) return { state: "release", version };
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as {
      commit?: unknown;
    };
    return {
      state: "local",
      commit: typeof marker.commit === "string" ? marker.commit : "unknown",
      version,
    };
  });
