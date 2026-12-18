#!/usr/bin/env node
//
// Swaps a local DocYantra build into node_modules and puts the release back.
// package.json and pnpm-lock.yaml never change.
//
//   pnpm engine:local [--yantra <path>]
//       Builds the four packages from a doc-yantra checkout (default
//       ../doc-yantra, relative to this checkout) with its
//       scripts/pack-local.sh, into tmp/local-engine/, and installs them in
//       place of the release. Takes 3 to 4 minutes.
//   pnpm engine:release
//       Deletes the four package folders and reinstalls the locked release.
//   pnpm engine:status
//       Prints "release <version>" or "local <commit>" for each package.
//
// pnpm hard-links package files from its store, so writing into an installed
// package folder would change the store copy too. This script never does:
// it deletes the folder and moves a freshly unpacked one into its place.
// Each swapped folder gets a .dockosha-local-engine.json marker naming the
// doc-yantra commit; pnpm never puts that file there, so a folder without it
// is the release.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { Buffer } from "node:buffer";
import console from "node:console";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{ name: string, file: string, integrity: string, tarball: string }} LocalEnginePackage
 * @typedef {{ directory: string, version: string, commit: string, dirty: boolean, packages: LocalEnginePackage[] }} LocalEngineManifest
 * @typedef {(command: string, args: string[], options: { cwd: string }) => number} RunCommand
 */

/** The four packages, in the order scripts/pack-local.sh packs them. */
export const ENGINE_PACKAGES = Object.freeze([
  "@samarthmn/doc-yantra-fonts",
  "@samarthmn/doc-yantra",
  "@samarthmn/doc-yantra-office",
  "@samarthmn/dockosha-provider-docyantra",
]);

/** Written into each swapped package folder; no marker means the release. */
export const LOCAL_ENGINE_MARKER = ".dockosha-local-engine.json";

/** Where pack-local.sh writes the tarballs, relative to the app root. */
export const LOCAL_ENGINE_DIRECTORY = path.join("tmp", "local-engine");

/** The doc-yantra checkout engine:local builds by default. */
export const DEFAULT_YANTRA_PATH = path.join("..", "doc-yantra");

// pnpm 11 answers a plain or --force install with "Already up to date" when
// the manifests and lockfile are unchanged, even with package folders
// missing. Skipping that shortcut reinstalls exactly the missing folders;
// --force would also install every other platform's optional packages.
export const RELEASE_INSTALL_ARGUMENTS = Object.freeze([
  "install",
  "--frozen-lockfile",
  "--no-optimistic-repeat-install",
]);

const APP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const DIRECT_PACKAGES = [
  "@samarthmn/dockosha-provider-docyantra",
  "@samarthmn/doc-yantra-fonts",
];
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const TARBALL_FILE_PATTERN = /^[A-Za-z0-9._-]+\.tgz$/u;
const USAGE =
  "Usage: node scripts/local-engine.mjs local [--yantra <path>] | release | status";

export class LocalEngineError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "LocalEngineError";
  }
}

/**
 * @param {string} appRoot
 * @param {string} name
 */
const installedPackageDirectory = (appRoot, name) =>
  path.join(appRoot, "node_modules", ...name.split("/"));

/** @param {string} file */
const hashFile = (file) => {
  const hash = createHash("sha512");
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  const descriptor = openSync(file, "r");
  try {
    for (;;) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return `sha512-${hash.digest("base64")}`;
};

/** @param {string} file */
const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Reads and checks the local-engine.json that scripts/pack-local.sh writes.
 *
 * @param {string} dir the pack-local.sh <out-dir>
 * @returns {LocalEngineManifest}
 */
export const readLocalEngineManifest = (dir) => {
  const directory = path.resolve(dir);
  const manifestPath = path.join(directory, "local-engine.json");
  /** @param {string} problem */
  const fail = (problem) => {
    throw new LocalEngineError(`${manifestPath}: ${problem}`);
  };
  if (!isFile(manifestPath)) {
    throw new LocalEngineError(
      `${manifestPath}: local-engine.json is missing, so scripts/pack-local.sh did not finish`,
    );
  }
  let value;
  try {
    value = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    fail("not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("expected an object");
  }
  if (typeof value.version !== "string" || !VERSION_PATTERN.test(value.version))
    fail("version must be a version number");
  if (typeof value.commit !== "string" || !COMMIT_PATTERN.test(value.commit))
    fail("commit must be a 40-character commit hash");
  if (typeof value.dirty !== "boolean") fail("dirty must be true or false");
  if (!Array.isArray(value.packages)) fail("packages must be a list");
  const packages = value.packages.map(
    (/** @type {unknown} */ entry, /** @type {number} */ index) => {
      if (!entry || typeof entry !== "object") {
        fail(`packages[${index}] must be an object`);
      }
      const { name, file, integrity } =
        /** @type {{ name?: unknown, file?: unknown, integrity?: unknown }} */ (
          entry
        );
      if (typeof name !== "string" || name.length === 0)
        fail(`packages[${index}].name is missing`);
      if (typeof file !== "string" || !TARBALL_FILE_PATTERN.test(file))
        fail(`packages[${index}].file must be a bare .tgz file name`);
      if (typeof integrity !== "string" || !INTEGRITY_PATTERN.test(integrity))
        fail(`packages[${index}].integrity must be a sha512 integrity`);
      return /** @type {LocalEnginePackage} */ ({
        name,
        file,
        integrity,
        tarball: path.join(directory, /** @type {string} */ (file)),
      });
    },
  );
  return {
    directory,
    version: value.version,
    commit: value.commit,
    dirty: value.dirty,
    packages,
  };
};

/**
 * Decides whether a local build may replace the installed packages: it must
 * hold exactly the four packages, at the version the app pins (so the
 * package freshness test still holds), with every tarball present and
 * matching its integrity.
 *
 * @param {LocalEngineManifest} manifest
 * @param {Record<string, string>} pins package name to the app's version
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export const checkSwapAllowed = (manifest, pins) => {
  const listed = manifest.packages.map(({ name }) => name);
  if (
    listed.length !== ENGINE_PACKAGES.length ||
    [...listed].sort().join("\n") !== [...ENGINE_PACKAGES].sort().join("\n")
  ) {
    return {
      ok: false,
      reason: `A local build must hold exactly the four engine packages (${ENGINE_PACKAGES.join(", ")}); this one holds ${listed.join(", ") || "none"}.`,
    };
  }
  for (const name of ENGINE_PACKAGES) {
    const pin = pins[name];
    if (typeof pin !== "string") {
      return { ok: false, reason: `The app has no pinned version of ${name}.` };
    }
    if (manifest.version !== pin) {
      return {
        ok: false,
        reason: `${name} is ${manifest.version} in the local build, but the app pins ${pin}. Build doc-yantra at ${pin}; engine:local never changes package.json or pnpm-lock.yaml.`,
      };
    }
  }
  for (const entry of manifest.packages) {
    if (!isFile(entry.tarball)) {
      return {
        ok: false,
        reason: `${entry.name}: ${entry.file} is missing from ${manifest.directory}.`,
      };
    }
    if (hashFile(entry.tarball) !== entry.integrity) {
      return {
        ok: false,
        reason: `${entry.name}: ${entry.file} does not match the integrity in local-engine.json.`,
      };
    }
  }
  return { ok: true };
};

/**
 * @param {string} packageDir
 * @returns {{ commit: string, dirty?: boolean } | null}
 */
const readMarker = (packageDir) => {
  const markerPath = path.join(packageDir, LOCAL_ENGINE_MARKER);
  if (!existsSync(markerPath)) return null;
  let marker;
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    marker = null;
  }
  if (
    typeof marker?.commit !== "string" ||
    !COMMIT_PATTERN.test(marker.commit)
  ) {
    throw new LocalEngineError(
      `${markerPath} is unreadable; run pnpm engine:release to reinstall the release`,
    );
  }
  return marker;
};

/**
 * Whether an installed package folder holds the release or a local build.
 *
 * @param {string} packageDir
 * @returns {"release" | { local: string }}
 */
export const packageState = (packageDir) => {
  if (!isFile(path.join(packageDir, "package.json"))) {
    throw new LocalEngineError(`${packageDir} is not installed`);
  }
  const marker = readMarker(packageDir);
  return marker === null ? "release" : { local: marker.commit };
};

/**
 * The version of each engine package that the app's lockfile pins, checked
 * against package.json's exact pins.
 *
 * @param {string} [appRoot]
 * @returns {Record<string, string>}
 */
export const readAppPins = (appRoot = APP_ROOT) => {
  const manifest = JSON.parse(
    readFileSync(path.join(appRoot, "package.json"), "utf8"),
  );
  const lockfile = readFileSync(path.join(appRoot, "pnpm-lock.yaml"), "utf8");
  /** @type {Record<string, string>} */
  const pins = {};
  for (const name of ENGINE_PACKAGES) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
    // A package with dependencies has the same key under packages: and
    // snapshots:, so count the distinct versions.
    const versions = [
      ...new Set(
        [
          ...lockfile.matchAll(new RegExp(`^  '${escaped}@([^'(]+)':$`, "gmu")),
        ].map((match) => match[1]),
      ),
    ].sort();
    if (versions.length !== 1) {
      throw new LocalEngineError(
        `pnpm-lock.yaml must lock exactly one version of ${name}; it locks ${versions.join(", ") || "none"}`,
      );
    }
    pins[name] = versions[0];
  }
  for (const name of DIRECT_PACKAGES) {
    const declared = manifest.dependencies?.[name];
    if (declared !== pins[name]) {
      throw new LocalEngineError(
        `package.json pins ${name} at ${declared ?? "nothing"}, but pnpm-lock.yaml locks ${pins[name]}; run pnpm install first`,
      );
    }
  }
  return pins;
};

/**
 * Moves a directory, copying when the two paths are on different disks.
 *
 * @param {string} from
 * @param {string} to
 */
const moveDirectory = (from, to) => {
  try {
    renameSync(from, to);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EXDEV") {
      throw error;
    }
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true, force: true });
  }
};

/**
 * Installs a finished pack-local.sh output in place of the four packages.
 * Every tarball is unpacked and checked before any installed folder is
 * touched, so a refused or broken build leaves node_modules as it was.
 *
 * @param {{ appRoot: string, packDir: string, pins: Record<string, string>, yantraRoot: string }} options
 * @returns {LocalEngineManifest}
 */
export const installLocalEngine = ({ appRoot, packDir, pins, yantraRoot }) => {
  const manifest = readLocalEngineManifest(packDir);
  const verdict = checkSwapAllowed(manifest, pins);
  if (!verdict.ok) throw new LocalEngineError(verdict.reason);

  const stagingRoot = path.join(manifest.directory, "unpacked");
  rmSync(stagingRoot, { recursive: true, force: true });
  mkdirSync(stagingRoot, { recursive: true });
  try {
    const installedAt = new Date().toISOString();
    const staged = manifest.packages.map((entry, index) => {
      const target = path.join(stagingRoot, String(index));
      mkdirSync(target);
      const result = spawnSync("tar", ["-xzf", entry.tarball, "-C", target], {
        encoding: "utf8",
      });
      if (result.error || result.status !== 0) {
        throw new LocalEngineError(
          `${entry.name}: could not unpack ${entry.file}: ${result.error?.message ?? result.stderr.trim()}`,
        );
      }
      const unpacked = path.join(target, "package");
      let packageJson;
      try {
        packageJson = JSON.parse(
          readFileSync(path.join(unpacked, "package.json"), "utf8"),
        );
      } catch {
        throw new LocalEngineError(
          `${entry.name}: ${entry.file} holds no package/package.json`,
        );
      }
      if (
        packageJson.name !== entry.name ||
        packageJson.version !== manifest.version
      ) {
        throw new LocalEngineError(
          `${entry.file} holds ${packageJson.name}@${packageJson.version}, not ${entry.name}@${manifest.version}`,
        );
      }
      writeFileSync(
        path.join(unpacked, LOCAL_ENGINE_MARKER),
        `${JSON.stringify(
          {
            commit: manifest.commit,
            dirty: manifest.dirty,
            version: manifest.version,
            integrity: entry.integrity,
            source: yantraRoot,
            installedAt,
          },
          null,
          2,
        )}\n`,
      );
      return { name: entry.name, unpacked };
    });

    for (const { name, unpacked } of staged) {
      const destination = installedPackageDirectory(appRoot, name);
      try {
        // Dependencies pnpm nested under the release folder stay with it.
        const nested = path.join(destination, "node_modules");
        if (
          existsSync(nested) &&
          !existsSync(path.join(unpacked, "node_modules"))
        ) {
          moveDirectory(nested, path.join(unpacked, "node_modules"));
        }
        // Remove pnpm's folder (its files are hard links into the store) and
        // put the new one in its place; nothing is written through a link.
        rmSync(destination, { recursive: true, force: true });
        mkdirSync(path.dirname(destination), { recursive: true });
        moveDirectory(unpacked, destination);
      } catch (error) {
        throw new LocalEngineError(
          `Could not install the local ${name}: ${error instanceof Error ? error.message : String(error)}. Run pnpm engine:release to reinstall the release.`,
        );
      }
    }
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
  return manifest;
};

/** @type {RunCommand} */
const runInherited = (command, args, { cwd }) => {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) {
    console.error(`${command} could not start: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
};

/**
 * pnpm engine:local: builds a doc-yantra checkout with its
 * scripts/pack-local.sh and installs the result.
 *
 * @param {{ appRoot?: string, yantraRoot: string, runCommand?: RunCommand, log?: (message: string) => void }} options
 * @returns {LocalEngineManifest}
 */
export const swapInLocalEngine = ({
  appRoot = APP_ROOT,
  yantraRoot,
  runCommand = runInherited,
  log = console.log,
}) => {
  const packLocal = path.join(yantraRoot, "scripts", "pack-local.sh");
  if (!isFile(packLocal)) {
    throw new LocalEngineError(
      `${packLocal} not found; pass --yantra <path to a doc-yantra checkout>`,
    );
  }
  if (!existsSync(path.join(appRoot, "node_modules"))) {
    throw new LocalEngineError(
      "node_modules is missing; run pnpm install first",
    );
  }
  const pins = readAppPins(appRoot);
  const outDirectory = path.join(appRoot, LOCAL_ENGINE_DIRECTORY);
  // pack-local.sh needs an empty or missing <out-dir>.
  rmSync(outDirectory, { recursive: true, force: true });
  log(
    `engine:local: building ${yantraRoot} into ${outDirectory}; this takes 3 to 4 minutes`,
  );
  const status = runCommand("bash", [packLocal, outDirectory], {
    cwd: yantraRoot,
  });
  if (status !== 0) {
    throw new LocalEngineError(
      `scripts/pack-local.sh failed (exit ${status}); node_modules was not changed`,
    );
  }
  return installLocalEngine({
    appRoot,
    packDir: outDirectory,
    pins,
    yantraRoot,
  });
};

/**
 * Reads the state of each installed engine package.
 *
 * @param {string} [appRoot]
 * @returns {{ ok: boolean, lines: string[] }}
 */
export const formatEngineStatus = (appRoot = APP_ROOT) => {
  const lines = [];
  const builds = new Set();
  let ok = true;
  for (const name of ENGINE_PACKAGES) {
    const directory = installedPackageDirectory(appRoot, name);
    if (!isFile(path.join(directory, "package.json"))) {
      lines.push(`${name}: missing (run pnpm engine:release)`);
      ok = false;
      continue;
    }
    try {
      const marker = readMarker(directory);
      if (marker === null) {
        const { version } = JSON.parse(
          readFileSync(path.join(directory, "package.json"), "utf8"),
        );
        lines.push(`${name}: release ${version}`);
        builds.add(`release ${version}`);
      } else {
        lines.push(
          `${name}: local ${marker.commit}${marker.dirty ? " (with uncommitted changes)" : ""}`,
        );
        builds.add(`local ${marker.commit}`);
      }
    } catch (error) {
      lines.push(
        `${name}: unknown (${error instanceof Error ? error.message : String(error)})`,
      );
      ok = false;
    }
  }
  if (!ok || builds.size > 1) {
    lines.push(
      "engine:status: the four packages are not from the same build; run pnpm engine:release, or pnpm engine:local again",
    );
    ok = false;
  }
  return { ok, lines };
};

/**
 * pnpm engine:release: deletes the four package folders and reinstalls the
 * locked release from the pnpm store (or npmjs.com).
 *
 * @param {{ appRoot?: string, runCommand?: RunCommand, log?: (message: string) => void }} [options]
 * @returns {{ ok: boolean, lines: string[] }}
 */
export const restoreReleaseEngine = ({
  appRoot = APP_ROOT,
  runCommand = runInherited,
  log = console.log,
} = {}) => {
  const pins = readAppPins(appRoot);
  for (const name of ENGINE_PACKAGES) {
    rmSync(installedPackageDirectory(appRoot, name), {
      recursive: true,
      force: true,
    });
  }
  log("engine:release: reinstalling the locked DocYantra packages");
  const status = runCommand("pnpm", [...RELEASE_INSTALL_ARGUMENTS], {
    cwd: appRoot,
  });
  if (status !== 0) {
    throw new LocalEngineError(
      `pnpm install failed (exit ${status}); the engine packages are not installed. Fix the error above and run pnpm engine:release again.`,
    );
  }
  rmSync(path.join(appRoot, LOCAL_ENGINE_DIRECTORY), {
    recursive: true,
    force: true,
  });
  const report = formatEngineStatus(appRoot);
  const expected = ENGINE_PACKAGES.map(
    (name) => `${name}: release ${pins[name]}`,
  );
  if (!report.ok || report.lines.join("\n") !== expected.join("\n")) {
    throw new LocalEngineError(
      `pnpm install did not restore the release:\n${report.lines.join("\n")}`,
    );
  }
  return report;
};

/**
 * @param {string[]} args the arguments after the script path
 * @param {string} [appRoot] relative --yantra paths resolve against it
 * @returns {{ command: "release" | "status" } | { command: "local", yantraRoot: string }}
 */
export const parseEngineArguments = (args, appRoot = APP_ROOT) => {
  const [command, ...rest] = args;
  // pnpm may pass through the "--" that separates script arguments.
  const options = rest.filter((argument) => argument !== "--");
  if (command === "release" || command === "status") {
    if (options.length > 0) {
      throw new LocalEngineError(`engine:${command} takes no arguments`);
    }
    return { command };
  }
  if (command === "local") {
    let yantra = DEFAULT_YANTRA_PATH;
    for (let index = 0; index < options.length; index += 1) {
      const option = options[index];
      if (option === "--yantra") {
        const value = options[index + 1];
        if (!value || value.startsWith("--")) {
          throw new LocalEngineError("--yantra needs a path");
        }
        yantra = value;
        index += 1;
      } else if (option.startsWith("--yantra=")) {
        yantra = option.slice("--yantra=".length);
        if (!yantra) throw new LocalEngineError("--yantra needs a path");
      } else {
        throw new LocalEngineError(`Unknown engine:local argument: ${option}`);
      }
    }
    return { command, yantraRoot: path.resolve(appRoot, yantra) };
  }
  throw new LocalEngineError(USAGE);
};

/** @param {string[]} args */
const main = (args) => {
  const options = parseEngineArguments(args);
  if (options.command === "status") {
    const report = formatEngineStatus();
    for (const line of report.lines) console.log(line);
    return report.ok ? 0 : 1;
  }
  if (options.command === "release") {
    const report = restoreReleaseEngine();
    for (const line of report.lines) console.log(line);
    console.log(
      "engine:release: the locked release is back. Restart pnpm dev, or rebuild, to use it.",
    );
    return 0;
  }
  const manifest = swapInLocalEngine({ yantraRoot: options.yantraRoot });
  const report = formatEngineStatus();
  for (const line of report.lines) console.log(line);
  if (manifest.dirty) {
    console.log(
      `engine:local: this build includes uncommitted changes in ${options.yantraRoot}.`,
    );
  }
  console.log(
    "engine:local: package.json and pnpm-lock.yaml are unchanged. Restart pnpm dev, or rebuild, to use the local build; run pnpm engine:release to go back to the release.",
  );
  return report.ok ? 0 : 1;
};

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
