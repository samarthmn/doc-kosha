#!/usr/bin/env node
//
// Links a built DocKosha add-on into this checkout and takes it out again.
// package.json and pnpm-lock.yaml never change.
//
//   pnpm premium:link [--path <dir>] [--no-build]
//       Copies an add-on's built files into .premium/ (gitignored). <dir> is
//       either a folder of built files (it holds dockosha-addon.json,
//       server.js and client.js) or an add-on checkout whose dist/ holds
//       them; the default is ../doc-kosha-premium, relative to this
//       checkout. For a checkout with a "build" script, the script first
//       runs `pnpm run build` there, unless --no-build is given.
//   pnpm premium:unlink
//       Deletes .premium/. The app is standalone again.
//   pnpm premium:status
//       Prints "standalone" or the linked add-on's id, revision and API
//       version, and exits 1 when the linked add-on is unusable.
//
// Restart `pnpm dev`, or rebuild, after linking or unlinking: next.config.ts
// decides once, at start, whether @dockosha/premium/* resolves to .premium/
// or to the empty stub in src/extensions/none/.
//
// Paired builds (task 2 of Sprint 3) add two more commands here, `fetch`
// and `verify`, in the COMMANDS table at the bottom.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import console from "node:console";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{ id: string, apiVersion: number, revision: string, features: string[] }} BuildManifest
 * @typedef {{ source: string, linkedAt: string, mode: string }} LinkRecord
 * @typedef {(command: string, args: string[], options: { cwd: string }) => number} RunCommand
 */

/** The linked add-on, relative to the app root. */
export const PREMIUM_DIRECTORY = ".premium";

/** Written by the add-on's build next to its entry files. */
export const BUILD_MANIFEST_FILE = "dockosha-addon.json";

/** The two entry files next.config.ts aliases. */
export const ENTRY_FILES = Object.freeze(["server.js", "client.js"]);

/** Written by this script into .premium/: where the files came from. */
export const LINK_RECORD_FILE = "dockosha-link.json";

/** The add-on checkout premium:link uses by default. */
export const DEFAULT_PREMIUM_PATH = path.join("..", "doc-kosha-premium");

/** Where an add-on checkout's build writes its files. */
export const CHECKOUT_BUILD_DIRECTORY = "dist";

const STAGING_DIRECTORY = path.join("tmp", "premium-link");
const ADDON_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const FORBIDDEN_BUILT_ENTRIES = new Set([".git", "node_modules", ".env"]);
const USAGE =
  "Usage: node scripts/premium.mjs link [--path <dir>] [--no-build] | unlink | status";

const APP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export class PremiumError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "PremiumError";
  }
}

/** @param {string} file */
const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** @param {string} directory */
const isDirectory = (directory) => {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The EXTENSION_API_VERSION the app was built with, read from the public
 * API package so the two can never disagree.
 *
 * @param {string} [appRoot]
 * @returns {number}
 */
export const readAppApiVersion = (appRoot = APP_ROOT) => {
  const source = readFileSync(
    path.join(appRoot, "packages", "extension-api", "src", "index.ts"),
    "utf8",
  );
  const match = /export const EXTENSION_API_VERSION\s*=\s*(\d+)\s*;/u.exec(
    source,
  );
  if (!match) {
    throw new PremiumError(
      "packages/extension-api/src/index.ts does not declare EXTENSION_API_VERSION",
    );
  }
  return Number(match[1]);
};

/**
 * Reads and checks a dockosha-addon.json.
 *
 * @param {string} directory
 * @returns {BuildManifest}
 */
export const readBuildManifest = (directory) => {
  const manifestPath = path.join(directory, BUILD_MANIFEST_FILE);
  /** @param {string} problem */
  const fail = (problem) => {
    throw new PremiumError(`${manifestPath}: ${problem}`);
  };
  if (!isFile(manifestPath)) fail(`${BUILD_MANIFEST_FILE} is missing`);
  let value;
  try {
    value = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    fail("not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("expected an object");
  }
  if (typeof value.id !== "string" || !ADDON_ID.test(value.id)) {
    fail("id must be lower-case letters, digits and -");
  }
  if (!Number.isInteger(value.apiVersion)) {
    fail("apiVersion must be a whole number");
  }
  if (typeof value.revision !== "string" || value.revision.trim() === "") {
    fail("revision must be a non-empty string");
  }
  if (
    !Array.isArray(value.features) ||
    value.features.some(
      (/** @type {unknown} */ feature) =>
        typeof feature !== "string" || feature === "",
    )
  ) {
    fail("features must be a list of feature keys");
  }
  return {
    id: value.id,
    apiVersion: value.apiVersion,
    revision: value.revision,
    features: [...value.features],
  };
};

/**
 * The folder of built files for a --path: the folder itself when it holds a
 * dockosha-addon.json, otherwise its dist/.
 *
 * @param {string} sourceRoot
 * @returns {string | null}
 */
export const findBuiltDirectory = (sourceRoot) => {
  if (isFile(path.join(sourceRoot, BUILD_MANIFEST_FILE))) return sourceRoot;
  const dist = path.join(sourceRoot, CHECKOUT_BUILD_DIRECTORY);
  if (isFile(path.join(dist, BUILD_MANIFEST_FILE))) return dist;
  return null;
};

/**
 * Every entry below a folder, failing on symlinks and on folders that only
 * a source checkout has (built files never contain them).
 *
 * @param {string} directory
 * @param {string} [relative]
 * @returns {string[]} relative file paths
 */
const listBuiltFiles = (directory, relative = "") => {
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(path.join(directory, relative)).sort()) {
    const entryRelative = relative ? path.join(relative, entry) : entry;
    const entryPath = path.join(directory, entryRelative);
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      throw new PremiumError(
        `${entryPath} is a symlink; an add-on build must hold plain files`,
      );
    }
    if (FORBIDDEN_BUILT_ENTRIES.has(entry)) {
      throw new PremiumError(
        `${entryPath} belongs to a source checkout, not to built files; pass the build output folder`,
      );
    }
    if (stat.isDirectory()) {
      files.push(...listBuiltFiles(directory, entryRelative));
    } else if (stat.isFile()) {
      files.push(entryRelative);
    }
  }
  return files;
};

/**
 * Decides whether a folder of built files may be linked.
 *
 * @param {string} builtDirectory
 * @param {number} appApiVersion
 * @returns {{ manifest: BuildManifest, files: string[] }}
 */
export const checkBuiltDirectory = (builtDirectory, appApiVersion) => {
  const manifest = readBuildManifest(builtDirectory);
  if (manifest.apiVersion !== appApiVersion) {
    throw new PremiumError(
      `${manifest.id} ${manifest.revision} was built for extension API ${manifest.apiVersion}, but this app has API ${appApiVersion}. Rebuild the add-on against this app; nothing was linked.`,
    );
  }
  for (const entry of ENTRY_FILES) {
    if (!isFile(path.join(builtDirectory, entry))) {
      throw new PremiumError(
        `${path.join(builtDirectory, entry)} is missing; an add-on build holds ${ENTRY_FILES.join(" and ")}`,
      );
    }
  }
  return { manifest, files: listBuiltFiles(builtDirectory) };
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

/** @param {string} sourceRoot */
const hasBuildScript = (sourceRoot) => {
  const packageJsonPath = path.join(sourceRoot, "package.json");
  if (!isFile(packageJsonPath)) return false;
  try {
    const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return typeof manifest?.scripts?.build === "string";
  } catch {
    return false;
  }
};

/**
 * Installs a folder of built files as .premium/, replacing any earlier link.
 * Everything is checked and copied to a staging folder first, so a refused
 * link leaves the current state as it was.
 *
 * @param {{ appRoot?: string, builtDirectory: string, source: string, mode?: string }} options
 * @returns {BuildManifest}
 */
export const installBuiltAddon = ({
  appRoot = APP_ROOT,
  builtDirectory,
  source,
  mode = "link",
}) => {
  const premiumRoot = path.join(appRoot, PREMIUM_DIRECTORY);
  const resolvedBuilt = path.resolve(builtDirectory);
  if (
    resolvedBuilt === premiumRoot ||
    resolvedBuilt.startsWith(`${premiumRoot}${path.sep}`)
  ) {
    throw new PremiumError(`${resolvedBuilt} is the linked copy itself`);
  }
  const { manifest } = checkBuiltDirectory(
    resolvedBuilt,
    readAppApiVersion(appRoot),
  );
  const stagingRoot = path.join(appRoot, STAGING_DIRECTORY);
  const stagedFiles = path.join(stagingRoot, "files");
  rmSync(stagingRoot, { recursive: true, force: true });
  mkdirSync(stagingRoot, { recursive: true });
  try {
    cpSync(resolvedBuilt, stagedFiles, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    /** @type {LinkRecord} */
    const record = { source, linkedAt: new Date().toISOString(), mode };
    writeFileSync(
      path.join(stagedFiles, LINK_RECORD_FILE),
      `${JSON.stringify(record, null, 2)}\n`,
    );
    rmSync(premiumRoot, { recursive: true, force: true });
    renameSync(stagedFiles, premiumRoot);
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
  return manifest;
};

/**
 * pnpm premium:link: builds the add-on when it is a checkout with a build
 * script, then links its built files.
 *
 * @param {{ appRoot?: string, sourceRoot: string, build?: boolean, runCommand?: RunCommand, log?: (message: string) => void }} options
 * @returns {BuildManifest}
 */
export const linkPremium = ({
  appRoot = APP_ROOT,
  sourceRoot,
  build = true,
  runCommand = runInherited,
  log = console.log,
}) => {
  if (!isDirectory(sourceRoot)) {
    throw new PremiumError(
      `${sourceRoot} is not a folder; pass --path <add-on checkout or built files>`,
    );
  }
  const isBuiltFolder = isFile(path.join(sourceRoot, BUILD_MANIFEST_FILE));
  if (!isBuiltFolder && build && hasBuildScript(sourceRoot)) {
    log(`premium:link: building ${sourceRoot} (pnpm run build)`);
    const status = runCommand("pnpm", ["run", "build"], { cwd: sourceRoot });
    if (status !== 0) {
      throw new PremiumError(
        `the add-on build failed (exit ${status}); nothing was linked. Run pnpm install in ${sourceRoot} if its dependencies are missing.`,
      );
    }
  }
  const builtDirectory = findBuiltDirectory(sourceRoot);
  if (!builtDirectory) {
    throw new PremiumError(
      `no ${BUILD_MANIFEST_FILE} in ${sourceRoot} or ${path.join(sourceRoot, CHECKOUT_BUILD_DIRECTORY)}; build the add-on first`,
    );
  }
  return installBuiltAddon({
    appRoot,
    builtDirectory,
    source: builtDirectory,
    mode: "link",
  });
};

/**
 * pnpm premium:unlink: deletes .premium/.
 *
 * @param {{ appRoot?: string }} [options]
 * @returns {boolean} whether an add-on was linked
 */
export const unlinkPremium = ({ appRoot = APP_ROOT } = {}) => {
  const premiumRoot = path.join(appRoot, PREMIUM_DIRECTORY);
  const wasLinked = existsSync(premiumRoot);
  rmSync(premiumRoot, { recursive: true, force: true });
  return wasLinked;
};

/**
 * @param {string} premiumRoot
 * @returns {LinkRecord | null}
 */
const readLinkRecord = (premiumRoot) => {
  try {
    const value = JSON.parse(
      readFileSync(path.join(premiumRoot, LINK_RECORD_FILE), "utf8"),
    );
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
};

/**
 * pnpm premium:status.
 *
 * @param {{ appRoot?: string }} [options]
 * @returns {{ ok: boolean, linked: boolean, lines: string[], manifest: BuildManifest | null }}
 */
export const premiumStatus = ({ appRoot = APP_ROOT } = {}) => {
  const premiumRoot = path.join(appRoot, PREMIUM_DIRECTORY);
  if (!existsSync(premiumRoot)) {
    return {
      ok: true,
      linked: false,
      manifest: null,
      lines: [
        "premium: standalone (no add-on linked; @dockosha/premium/* resolves to src/extensions/none/)",
      ],
    };
  }
  /** @type {string[]} */
  const lines = [];
  let manifest = null;
  let ok = true;
  try {
    manifest = readBuildManifest(premiumRoot);
    lines.push(
      `premium: ${manifest.id} revision ${manifest.revision}, extension API ${manifest.apiVersion}`,
    );
    lines.push(
      `premium: features ${manifest.features.length > 0 ? manifest.features.join(", ") : "none"}`,
    );
    const appApiVersion = readAppApiVersion(appRoot);
    if (manifest.apiVersion !== appApiVersion) {
      lines.push(
        `premium: the app has extension API ${appApiVersion}, so it ignores this add-on and runs standalone; rebuild the add-on and link it again`,
      );
      ok = false;
    }
  } catch (error) {
    lines.push(
      `premium: ${PREMIUM_DIRECTORY}/ is unusable (${error instanceof Error ? error.message : String(error)}); run pnpm premium:unlink`,
    );
    ok = false;
  }
  for (const entry of ENTRY_FILES) {
    if (!isFile(path.join(premiumRoot, entry))) {
      lines.push(
        `premium: ${PREMIUM_DIRECTORY}/${entry} is missing, so the app uses the stub; run pnpm premium:link again`,
      );
      ok = false;
    }
  }
  const record = readLinkRecord(premiumRoot);
  if (record) {
    lines.push(
      `premium: ${record.mode ?? "link"} from ${record.source ?? "unknown"} at ${record.linkedAt ?? "unknown"}`,
    );
  }
  return { ok, linked: true, manifest, lines };
};

/**
 * @param {string[]} args the arguments after the command
 * @param {string} [appRoot] relative --path values resolve against it
 * @returns {{ sourceRoot: string, build: boolean }}
 */
export const parseLinkArguments = (args, appRoot = APP_ROOT) => {
  let sourcePath = DEFAULT_PREMIUM_PATH;
  let build = true;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--path") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        throw new PremiumError("--path needs a folder");
      }
      sourcePath = value;
      index += 1;
    } else if (option.startsWith("--path=")) {
      sourcePath = option.slice("--path=".length);
      if (!sourcePath) throw new PremiumError("--path needs a folder");
    } else if (option === "--no-build") {
      build = false;
    } else {
      throw new PremiumError(`Unknown premium:link argument: ${option}`);
    }
  }
  return { sourceRoot: path.resolve(appRoot, sourcePath), build };
};

/** @param {string} command @param {string[]} options */
const expectNoArguments = (command, options) => {
  if (options.length > 0) {
    throw new PremiumError(`premium:${command} takes no arguments`);
  }
};

/** @type {Record<string, (options: string[]) => number>} */
const COMMANDS = {
  link: (options) => {
    const { sourceRoot, build } = parseLinkArguments(options);
    const manifest = linkPremium({ sourceRoot, build });
    for (const line of premiumStatus().lines) console.log(line);
    console.log(
      `premium:link: linked ${manifest.id} ${manifest.revision}. package.json and pnpm-lock.yaml are unchanged. Restart pnpm dev, or rebuild, to use it; run pnpm premium:unlink to go back to standalone.`,
    );
    return 0;
  },
  unlink: (options) => {
    expectNoArguments("unlink", options);
    const wasLinked = unlinkPremium();
    console.log(
      wasLinked
        ? "premium:unlink: removed .premium/. The app is standalone; restart pnpm dev, or rebuild, to drop the add-on."
        : "premium:unlink: no add-on was linked; the app is standalone.",
    );
    return 0;
  },
  status: (options) => {
    expectNoArguments("status", options);
    const report = premiumStatus();
    for (const line of report.lines) console.log(line);
    return report.ok ? 0 : 1;
  },
  // Paired builds add `fetch` (clone DOCKOSHA_PREMIUM_REPO at
  // DOCKOSHA_PREMIUM_REF, build it and install it with installBuiltAddon)
  // and `verify` (fail before a build when a required add-on is missing or
  // has another API version or revision) here.
};

/** @param {string[]} args */
const main = (args) => {
  const [command, ...rest] = args;
  // pnpm may pass through the "--" that separates script arguments.
  const options = rest.filter((argument) => argument !== "--");
  const run = command ? COMMANDS[command] : undefined;
  if (!run || !Object.prototype.hasOwnProperty.call(COMMANDS, command)) {
    throw new PremiumError(USAGE);
  }
  return run(options);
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
