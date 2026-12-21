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
//   pnpm premium:fetch
//       Clones DOCKOSHA_PREMIUM_REPO at DOCKOSHA_PREMIUM_REF into tmp/,
//       installs and builds it there, and installs the built files into
//       .premium/ like premium:link. DOCKOSHA_PREMIUM_REPO is a Git URL or,
//       for local testing, a path to a Git checkout or bare repository.
//       DOCKOSHA_PREMIUM_TOKEN, when set, authenticates HTTPS fetches and is
//       never printed or written to disk.
//   pnpm premium:verify
//       Runs before a build. With DOCKOSHA_PREMIUM_REQUIRED=1 it fails, with
//       a readable reason, unless .premium/ holds a usable add-on for this
//       app's extension API at the revision DOCKOSHA_PREMIUM_REF names.
//       Otherwise it passes: a standalone build is allowed.
//   node scripts/premium.mjs prebuild
//       What `pnpm build` (and build:staging, build:production) run first:
//       premium:fetch when DOCKOSHA_PREMIUM_REPO is set, then
//       premium:verify. With none of the four settings it only prints that
//       the build is standalone.

import { Buffer } from "node:buffer";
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
import { URL, fileURLToPath, pathToFileURL } from "node:url";

/**
 * @typedef {{ id: string, apiVersion: number, revision: string, features: string[] }} BuildManifest
 * @typedef {{ source: string, linkedAt: string, mode: string, ref?: string, commit?: string }} LinkRecord
 * @typedef {(command: string, args: string[], options: { cwd: string, env?: NodeJS.ProcessEnv }) => number} RunCommand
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
  "Usage: node scripts/premium.mjs link [--path <dir>] [--no-build] | unlink | status | fetch | verify | prebuild";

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
const runInherited = (command, args, { cwd, env }) => {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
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
 * @param {{ appRoot?: string, builtDirectory: string, source: string, mode?: string, details?: { ref?: string, commit?: string } }} options
 * @returns {BuildManifest}
 */
export const installBuiltAddon = ({
  appRoot = APP_ROOT,
  builtDirectory,
  source,
  mode = "link",
  details = {},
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
    const record = {
      source,
      linkedAt: new Date().toISOString(),
      mode,
      ...details,
    };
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
    const fetched =
      record.mode === "fetch" && record.ref
        ? ` (ref ${record.ref}, commit ${record.commit ?? "unknown"})`
        : "";
    lines.push(
      `premium: ${record.mode ?? "link"} from ${record.source ?? "unknown"}${fetched} at ${record.linkedAt ?? "unknown"}`,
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

// ---------------------------------------------------------------------------
// Paired builds: premium:fetch, premium:verify and the prebuild step.

/** The four build settings (env.example, docs/architecture.md). */
export const PREMIUM_SETTINGS = Object.freeze({
  required: "DOCKOSHA_PREMIUM_REQUIRED",
  ref: "DOCKOSHA_PREMIUM_REF",
  repo: "DOCKOSHA_PREMIUM_REPO",
  token: "DOCKOSHA_PREMIUM_TOKEN",
});

/** Where premium:fetch clones and builds the add-on, relative to the app. */
export const FETCH_DIRECTORY = path.join("tmp", "premium-fetch");

/** Set for the add-on's install and build: the app it builds against. */
const ADDON_APP_DIR_SETTING = "DOCKOSHA_APP_DIR";
/** The add-on build's own revision override; never passed through. */
const ADDON_REVISION_SETTING = "DOCKOSHA_PREMIUM_REVISION";

const URL_LIKE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;
const SCP_LIKE = /^[^\s/@]+@[^\s/:]+:/u;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const COMMIT_PREFIX = /^[0-9a-f]{7,64}$/u;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * @typedef {{ required: boolean, ref: string | null, repo: string | null, token: string | null }} PremiumSettings
 * @typedef {{ status: number, stdout: string, stderr: string }} GitResult
 * @typedef {(args: string[], options: { cwd: string, env: NodeJS.ProcessEnv }) => GitResult} RunGit
 */

/**
 * Reads the four DOCKOSHA_PREMIUM_* settings. DOCKOSHA_PREMIUM_REQUIRED must
 * be 1, 0 or empty, so a typo cannot quietly allow a standalone build.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {PremiumSettings}
 */
export const readPremiumSettings = (env = process.env) => {
  /** @param {string} name */
  const read = (name) => {
    const value = env[name]?.trim();
    return value ? value : null;
  };
  const required = read(PREMIUM_SETTINGS.required);
  if (required !== null && required !== "1" && required !== "0") {
    throw new PremiumError(
      `${PREMIUM_SETTINGS.required} is "${required}"; use 1 (the build needs the add-on) or 0 / unset (a standalone build is allowed)`,
    );
  }
  return {
    required: required === "1",
    ref: read(PREMIUM_SETTINGS.ref),
    repo: read(PREMIUM_SETTINGS.repo),
    token: env[PREMIUM_SETTINGS.token]
      ? String(env[PREMIUM_SETTINGS.token])
      : null,
  };
};

/**
 * A repository location safe to print: credentials in a URL are dropped.
 *
 * @param {string} repo
 */
export const describeRepository = (repo) => {
  if (!URL_LIKE.test(repo)) return repo;
  try {
    const url = new URL(repo);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return "<the configured repository>";
  }
};

/**
 * What Git should fetch from: URLs and user@host:path as given, anything
 * else as a local path (relative to the app) turned into a file:// URL so a
 * shallow fetch works.
 *
 * @param {string} repo
 * @param {string} appRoot
 */
export const resolveRepositoryLocation = (repo, appRoot = APP_ROOT) => {
  if (URL_LIKE.test(repo) || SCP_LIKE.test(repo)) return repo;
  const local = path.resolve(appRoot, repo);
  if (!isDirectory(local)) {
    throw new PremiumError(
      `${PREMIUM_SETTINGS.repo} is not a URL and ${local} is not a folder; give a Git URL or the path of a Git checkout`,
    );
  }
  return pathToFileURL(local).href;
};

/**
 * Git settings, passed through the environment so they never show in a
 * process list or a config file, that send the token to the repository's
 * host only.
 *
 * @param {string} location
 * @param {string | null} token
 * @param {NodeJS.ProcessEnv} baseEnv
 * @returns {NodeJS.ProcessEnv}
 */
const gitEnvironment = (location, token, baseEnv) => {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv, GIT_TERMINAL_PROMPT: "0" };
  delete env[PREMIUM_SETTINGS.token];
  if (!token) return env;
  let origin;
  try {
    const url = new URL(location);
    if (url.protocol !== "https:" && url.protocol !== "http:") return env;
    origin = `${url.protocol}//${url.host}/`;
  } catch {
    return env;
  }
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  env.GIT_CONFIG_COUNT = String(index + 1);
  env[`GIT_CONFIG_KEY_${index}`] = `http.${origin}.extraHeader`;
  env[`GIT_CONFIG_VALUE_${index}`] = `Authorization: Basic ${basic}`;
  return env;
};

/**
 * Removes the token, its encoded form and URL credentials from text that
 * is about to be printed.
 *
 * @param {string} text
 * @param {{ token: string | null, repo: string }} secrets
 */
export const redactSecrets = (text, { token, repo }) => {
  let result = text;
  /** @type {string[]} */
  const values = [];
  if (token) {
    values.push(
      token,
      Buffer.from(`x-access-token:${token}`).toString("base64"),
    );
  }
  if (URL_LIKE.test(repo)) {
    try {
      const url = new URL(repo);
      if (url.password)
        values.push(decodeURIComponent(url.password), url.password);
      if (url.username)
        values.push(decodeURIComponent(url.username), url.username);
    } catch {
      // Not a URL Git could use either; nothing to redact.
    }
  }
  for (const value of values) {
    if (value.length >= 4) result = result.split(value).join("***");
  }
  return result;
};

/** @type {RunGit} */
const runGitCaptured = (args, { cwd, env }) => {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.error) {
    return { status: 1, stdout: "", stderr: result.error.message };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

/**
 * pnpm premium:fetch: clones the add-on at DOCKOSHA_PREMIUM_REF, installs and
 * builds it under tmp/premium-fetch/, and installs the built files into
 * .premium/. The clone is always removed afterwards.
 *
 * @param {{ appRoot?: string, env?: NodeJS.ProcessEnv, runCommand?: RunCommand, runGit?: RunGit, log?: (message: string) => void }} [options]
 * @returns {{ manifest: BuildManifest, commit: string }}
 */
export const fetchPremium = ({
  appRoot = APP_ROOT,
  env = process.env,
  runCommand = runInherited,
  runGit = runGitCaptured,
  log = console.log,
} = {}) => {
  const settings = readPremiumSettings(env);
  if (!settings.repo) {
    throw new PremiumError(
      `${PREMIUM_SETTINGS.repo} is not set, so there is nothing to fetch. Set it to the add-on's Git URL (or a local checkout path), or use pnpm premium:link for a local checkout.`,
    );
  }
  if (!settings.ref) {
    throw new PremiumError(
      `${PREMIUM_SETTINGS.ref} is not set. Name the add-on branch, tag or commit to build: app staging pairs with add-on staging, app main with add-on main.`,
    );
  }
  const { repo, ref, token } = settings;
  if (!SAFE_REF.test(ref) || ref.includes("..")) {
    throw new PremiumError(
      `${PREMIUM_SETTINGS.ref} "${ref}" is not a branch, tag or commit name`,
    );
  }
  const shownRepo = describeRepository(repo);
  const location = resolveRepositoryLocation(repo, appRoot);
  const gitEnv = gitEnvironment(location, token, env);
  /** @param {string} text */
  const redact = (text) => redactSecrets(text, { token, repo });

  const workRoot = path.join(appRoot, FETCH_DIRECTORY);
  const checkout = path.join(workRoot, "addon");
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true });
  try {
    /** @param {string[]} args @param {string} what */
    const git = (args, what) => {
      const result = runGit(args, { cwd: checkout, env: gitEnv });
      if (result.status !== 0) {
        const detail = redact(result.stderr.trim() || result.stdout.trim());
        throw new PremiumError(
          `premium:fetch: could not ${what}${detail ? `:\n${detail}` : ""}`,
        );
      }
      return result.stdout.trim();
    };

    mkdirSync(checkout, { recursive: true });
    log(`premium:fetch: fetching ${ref} from ${shownRepo}`);
    git(["init", "--quiet"], "prepare the clone");
    const shallow = runGit(
      ["fetch", "--quiet", "--depth", "1", "--no-tags", location, ref],
      { cwd: checkout, env: gitEnv },
    );
    if (shallow.status === 0) {
      git(
        ["checkout", "--quiet", "--detach", "FETCH_HEAD"],
        `check out ${ref}`,
      );
    } else if (COMMIT_PREFIX.test(ref.toLowerCase())) {
      // A short commit id cannot be fetched by name: fetch the branches and
      // look the commit up.
      git(
        [
          "fetch",
          "--quiet",
          "--no-tags",
          location,
          "+refs/heads/*:refs/remotes/source/*",
        ],
        `fetch ${shownRepo}`,
      );
      const commit = git(
        ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        `find commit ${ref} in ${shownRepo}`,
      );
      git(["checkout", "--quiet", "--detach", commit], `check out ${ref}`);
    } else {
      const detail = redact(shallow.stderr.trim());
      throw new PremiumError(
        `premium:fetch: could not fetch ${ref} from ${shownRepo}. Check ${PREMIUM_SETTINGS.repo}, ${PREMIUM_SETTINGS.ref} and, for a private repository, ${PREMIUM_SETTINGS.token}.${detail ? `\n${detail}` : ""}`,
      );
    }
    const commit = git(["rev-parse", "HEAD"], "read the fetched commit");

    /** @type {NodeJS.ProcessEnv} */
    const buildEnv = { ...env, [ADDON_APP_DIR_SETTING]: appRoot };
    delete buildEnv[PREMIUM_SETTINGS.token];
    delete buildEnv[ADDON_REVISION_SETTING];
    log(`premium:fetch: installing the add-on's dependencies (${commit})`);
    const installStatus = runCommand("pnpm", ["install", "--frozen-lockfile"], {
      cwd: checkout,
      env: buildEnv,
    });
    if (installStatus !== 0) {
      throw new PremiumError(
        `premium:fetch: pnpm install failed in the add-on at ${commit} (exit ${installStatus}); nothing was installed`,
      );
    }
    log("premium:fetch: building the add-on (pnpm run build)");
    const buildStatus = runCommand("pnpm", ["run", "build"], {
      cwd: checkout,
      env: buildEnv,
    });
    if (buildStatus !== 0) {
      throw new PremiumError(
        `premium:fetch: the add-on build failed at ${commit} (exit ${buildStatus}); nothing was installed`,
      );
    }
    const builtDirectory = findBuiltDirectory(checkout);
    if (!builtDirectory) {
      throw new PremiumError(
        `premium:fetch: the add-on build at ${commit} wrote no ${BUILD_MANIFEST_FILE} (expected ${CHECKOUT_BUILD_DIRECTORY}/${BUILD_MANIFEST_FILE}); nothing was installed`,
      );
    }
    const built = readBuildManifest(builtDirectory);
    if (built.revision !== commit) {
      throw new PremiumError(
        `premium:fetch: the add-on build says revision ${built.revision}, but the fetched commit is ${commit}; nothing was installed`,
      );
    }
    const manifest = installBuiltAddon({
      appRoot,
      builtDirectory,
      source: shownRepo,
      mode: "fetch",
      details: { ref, commit },
    });
    log(
      `premium:fetch: installed ${manifest.id} ${manifest.revision} (extension API ${manifest.apiVersion}) into ${PREMIUM_DIRECTORY}/`,
    );
    return { manifest, commit };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
};

/**
 * Whether a linked add-on's revision is the one DOCKOSHA_PREMIUM_REF names:
 * the same text, a commit id it starts with, or the branch or tag that
 * premium:fetch resolved to exactly this commit.
 *
 * @param {{ revision: string, ref: string, record: LinkRecord | null }} options
 */
export const revisionMatchesRef = ({ revision, ref, record }) => {
  if (revision === ref) return true;
  const lowerRef = ref.toLowerCase();
  if (
    COMMIT_PREFIX.test(lowerRef) &&
    FULL_COMMIT.test(revision) &&
    revision.startsWith(lowerRef)
  ) {
    return true;
  }
  return (
    record?.mode === "fetch" && record.ref === ref && record.commit === revision
  );
};

/**
 * pnpm premium:verify.
 *
 * @param {{ appRoot?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: boolean, lines: string[] }}
 */
export const verifyPremium = ({
  appRoot = APP_ROOT,
  env = process.env,
} = {}) => {
  const settings = readPremiumSettings(env);
  const premiumRoot = path.join(appRoot, PREMIUM_DIRECTORY);
  if (!settings.required) {
    const status = premiumStatus({ appRoot });
    return {
      ok: true,
      lines: [
        `premium:verify: ${PREMIUM_SETTINGS.required} is not 1, so a standalone build is allowed`,
        ...status.lines,
      ],
    };
  }
  /** @param {string} problem @param {string} fix */
  const refuse = (problem, fix) => ({
    ok: false,
    lines: [
      `premium:verify: this build needs the DocKosha add-on (${PREMIUM_SETTINGS.required}=1), but ${problem}.`,
      fix,
      "The build stopped before compiling anything.",
    ],
  });
  const { ref } = settings;
  if (!ref) {
    return refuse(
      `${PREMIUM_SETTINGS.ref} is not set, so there is no revision to check`,
      `Set ${PREMIUM_SETTINGS.ref} to the add-on branch, tag or commit this build must include (app staging pairs with add-on staging, app main with add-on main).`,
    );
  }
  const fetchHint = settings.repo
    ? `Check ${PREMIUM_SETTINGS.repo} and ${PREMIUM_SETTINGS.ref}.`
    : `Set ${PREMIUM_SETTINGS.repo} (and ${PREMIUM_SETTINGS.token} for a private repository) so the build fetches it, or link it with pnpm premium:link.`;
  if (!existsSync(premiumRoot)) {
    return refuse(
      `no add-on is linked (${PREMIUM_DIRECTORY}/ does not exist)`,
      fetchHint,
    );
  }
  let manifest;
  try {
    manifest = readBuildManifest(premiumRoot);
  } catch (error) {
    return refuse(
      `the linked add-on is unusable: ${error instanceof Error ? error.message : String(error)}`,
      `Run pnpm premium:unlink, then fetch or link the add-on again. ${fetchHint}`,
    );
  }
  for (const entry of ENTRY_FILES) {
    if (!isFile(path.join(premiumRoot, entry))) {
      return refuse(
        `the linked add-on has no ${PREMIUM_DIRECTORY}/${entry}`,
        `Run pnpm premium:unlink, then fetch or link the add-on again. ${fetchHint}`,
      );
    }
  }
  const appApiVersion = readAppApiVersion(appRoot);
  if (manifest.apiVersion !== appApiVersion) {
    return refuse(
      `the linked add-on ${manifest.id} ${manifest.revision} was built for extension API ${manifest.apiVersion} and this app has extension API ${appApiVersion}`,
      "Build the add-on from the branch that pairs with this app branch (staging with staging, main with main), so both use the same extension API.",
    );
  }
  const record = readLinkRecord(premiumRoot);
  if (!revisionMatchesRef({ revision: manifest.revision, ref, record })) {
    const linked =
      record?.mode === "fetch" && record.ref
        ? `${manifest.revision} (fetched as ${record.ref})`
        : manifest.revision;
    return refuse(
      `the linked add-on has revision ${linked} and ${PREMIUM_SETTINGS.ref} is ${ref}`,
      COMMIT_PREFIX.test(ref.toLowerCase()) || record?.mode === "fetch"
        ? `Fetch or link the add-on at ${ref}, or set ${PREMIUM_SETTINGS.ref} to the revision you mean to ship. ${fetchHint}`
        : `${ref} names a branch or tag, which only premium:fetch can resolve; set ${PREMIUM_SETTINGS.repo} so the build fetches it, or set ${PREMIUM_SETTINGS.ref} to a commit id.`,
    );
  }
  return {
    ok: true,
    lines: [
      `premium:verify: ${manifest.id} ${manifest.revision} matches ${PREMIUM_SETTINGS.ref}=${ref}, extension API ${manifest.apiVersion}`,
    ],
  };
};

/**
 * The step every build command runs first: premium:fetch when
 * DOCKOSHA_PREMIUM_REPO is set, then premium:verify.
 *
 * @param {{ appRoot?: string, env?: NodeJS.ProcessEnv, log?: (message: string) => void }} [options]
 * @returns {{ ok: boolean, lines: string[] }}
 */
export const prepareBuild = ({
  appRoot = APP_ROOT,
  env = process.env,
  log = console.log,
} = {}) => {
  const settings = readPremiumSettings(env);
  if (settings.repo) fetchPremium({ appRoot, env, log });
  return verifyPremium({ appRoot, env });
};

/** @param {string} command @param {string[]} options */
const expectNoArguments = (command, options) => {
  if (options.length > 0) {
    throw new PremiumError(`premium:${command} takes no arguments`);
  }
};

/** @param {{ ok: boolean, lines: string[] }} report */
const printVerifyReport = (report) => {
  for (const line of report.lines) {
    if (report.ok) console.log(line);
    else console.error(line);
  }
  return report.ok ? 0 : 1;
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
  fetch: (options) => {
    expectNoArguments("fetch", options);
    fetchPremium();
    for (const line of premiumStatus().lines) console.log(line);
    return 0;
  },
  verify: (options) => {
    expectNoArguments("verify", options);
    return printVerifyReport(verifyPremium());
  },
  prebuild: (options) => {
    expectNoArguments("prebuild", options);
    return printVerifyReport(prepareBuild());
  },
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
