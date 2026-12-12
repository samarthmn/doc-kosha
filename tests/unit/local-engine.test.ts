import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  ENGINE_PACKAGES,
  LOCAL_ENGINE_DIRECTORY,
  LOCAL_ENGINE_MARKER,
  RELEASE_INSTALL_ARGUMENTS,
  checkSwapAllowed,
  formatEngineStatus,
  installLocalEngine,
  packageState,
  parseEngineArguments,
  readAppPins,
  readLocalEngineManifest,
  restoreReleaseEngine,
  swapInLocalEngine,
} from "../../scripts/local-engine.mjs";

const VERSION = "0.0.28";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PINS = Object.fromEntries(ENGINE_PACKAGES.map((name) => [name, VERSION]));

const makeScratch = (t: TestContext) => {
  const parent = path.join(process.cwd(), "tmp");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, "local-engine-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

const sha512 = (bytes: Buffer) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

const tarballName = (name: string, version: string) =>
  `${name.slice(1).replace("/", "-")}-${version}.tgz`;

// Writes what scripts/pack-local.sh leaves in its <out-dir>: one npm-style
// tarball per package and local-engine.json.
const writePack = (
  directory: string,
  {
    version = VERSION,
    names = [...ENGINE_PACKAGES],
    dirty = false,
  }: { version?: string; names?: string[]; dirty?: boolean } = {},
) => {
  mkdirSync(directory, { recursive: true });
  const packages = names.map((name) => {
    const source = mkdtempSync(path.join(directory, "source-"));
    mkdirSync(path.join(source, "package"));
    writeFileSync(
      path.join(source, "package", "package.json"),
      `${JSON.stringify({ name, version })}\n`,
    );
    writeFileSync(
      path.join(source, "package", "index.cjs"),
      `module.exports = ${JSON.stringify(`local ${name}`)};\n`,
    );
    const file = tarballName(name, version);
    const result = spawnSync(
      "tar",
      ["-czf", path.join(directory, file), "-C", source, "package"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    rmSync(source, { recursive: true, force: true });
    return {
      name,
      file,
      integrity: sha512(readFileSync(path.join(directory, file))),
    };
  });
  writeFileSync(
    path.join(directory, "local-engine.json"),
    `${JSON.stringify({ version, commit: COMMIT, dirty, packages }, null, 2)}\n`,
  );
};

// A minimal app checkout whose engine packages are hard links into a fake
// pnpm store, as pnpm installs them.
const writeApp = (root: string) => {
  const store = path.join(root, "store");
  mkdirSync(store, { recursive: true });
  for (const name of ENGINE_PACKAGES) {
    const packageDirectory = path.join(
      root,
      "node_modules",
      ...name.split("/"),
    );
    mkdirSync(packageDirectory, { recursive: true });
    const stored = path.join(store, `${name.slice(1).replace("/", "-")}.json`);
    // Unlike the local build's manifest, so a write through the link shows.
    writeFileSync(
      stored,
      `${JSON.stringify({ name, version: VERSION, description: "release" })}\n`,
    );
    linkSync(stored, path.join(packageDirectory, "package.json"));
  }
  return store;
};

const installedDirectory = (root: string, name: string) =>
  path.join(root, "node_modules", ...name.split("/"));

test("readLocalEngineManifest reads the pack-local.sh output", (t) => {
  const pack = path.join(makeScratch(t), "pack");
  writePack(pack);
  const manifest = readLocalEngineManifest(pack);
  assert.equal(manifest.directory, pack);
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.commit, COMMIT);
  assert.equal(manifest.dirty, false);
  assert.deepEqual(
    manifest.packages.map(({ name }) => name),
    [...ENGINE_PACKAGES],
  );
  for (const entry of manifest.packages) {
    assert.equal(entry.tarball, path.join(pack, entry.file));
  }
});

test("readLocalEngineManifest rejects a missing or malformed local-engine.json", (t) => {
  const scratch = makeScratch(t);
  assert.throws(
    () => readLocalEngineManifest(scratch),
    /local-engine\.json is missing/u,
  );
  const pack = path.join(scratch, "pack");
  writePack(pack);
  const manifestPath = path.join(pack, "local-engine.json");
  const value = JSON.parse(readFileSync(manifestPath, "utf8"));
  value.packages[0].file = "../outside.tgz";
  writeFileSync(manifestPath, JSON.stringify(value));
  assert.throws(
    () => readLocalEngineManifest(pack),
    /packages\[0\]\.file must be a bare \.tgz file name/u,
  );
  writeFileSync(manifestPath, "{");
  assert.throws(() => readLocalEngineManifest(pack), /not valid JSON/u);
});

test("a local build whose version differs from the app's pin is refused", (t) => {
  const pack = path.join(makeScratch(t), "pack");
  writePack(pack, { version: "0.0.29" });
  const verdict = checkSwapAllowed(readLocalEngineManifest(pack), PINS);
  assert.equal(verdict.ok, false);
  assert.match(
    verdict.ok ? "" : verdict.reason,
    /doc-yantra-fonts is 0\.0\.29 in the local build, but the app pins 0\.0\.28/u,
  );
  assert.deepEqual(
    checkSwapAllowed(readLocalEngineManifest(pack), {
      ...PINS,
      ...Object.fromEntries(ENGINE_PACKAGES.map((name) => [name, "0.0.29"])),
    }),
    { ok: true },
  );
});

test("a local build with a missing tarball is refused", (t) => {
  const pack = path.join(makeScratch(t), "pack");
  writePack(pack);
  const manifest = readLocalEngineManifest(pack);
  assert.deepEqual(checkSwapAllowed(manifest, PINS), { ok: true });
  unlinkSync(manifest.packages[2].tarball);
  const verdict = checkSwapAllowed(manifest, PINS);
  assert.equal(verdict.ok, false);
  assert.match(
    verdict.ok ? "" : verdict.reason,
    new RegExp(
      `${manifest.packages[2].file.replaceAll(".", "\\.")} is missing`,
      "u",
    ),
  );
});

test("a tarball that does not match its integrity is refused", (t) => {
  const pack = path.join(makeScratch(t), "pack");
  writePack(pack);
  const manifest = readLocalEngineManifest(pack);
  writeFileSync(manifest.packages[1].tarball, "not the packed bytes");
  const verdict = checkSwapAllowed(manifest, PINS);
  assert.equal(verdict.ok, false);
  assert.match(
    verdict.ok ? "" : verdict.reason,
    /does not match the integrity in local-engine\.json/u,
  );
});

test("a local build without exactly the four engine packages is refused", (t) => {
  const pack = path.join(makeScratch(t), "pack");
  writePack(pack, { names: ENGINE_PACKAGES.slice(0, 3) });
  const verdict = checkSwapAllowed(readLocalEngineManifest(pack), PINS);
  assert.equal(verdict.ok, false);
  assert.match(verdict.ok ? "" : verdict.reason, /exactly the four/u);
});

test("a marker means a local build and no marker means the release", (t) => {
  const packageDirectory = path.join(makeScratch(t), "package");
  assert.throws(() => packageState(packageDirectory), /is not installed/u);
  mkdirSync(packageDirectory);
  writeFileSync(path.join(packageDirectory, "package.json"), "{}\n");
  assert.equal(packageState(packageDirectory), "release");
  writeFileSync(
    path.join(packageDirectory, LOCAL_ENGINE_MARKER),
    `${JSON.stringify({ commit: COMMIT })}\n`,
  );
  assert.deepEqual(packageState(packageDirectory), { local: COMMIT });
  writeFileSync(path.join(packageDirectory, LOCAL_ENGINE_MARKER), "{}");
  assert.throws(() => packageState(packageDirectory), /pnpm engine:release/u);
});

test("the swap replaces pnpm's package folders instead of writing through their hard links", (t) => {
  const root = makeScratch(t);
  const store = writeApp(root);
  const storeBefore = new Map(
    readdirSync(store).map((file) => [
      file,
      readFileSync(path.join(store, file), "utf8"),
    ]),
  );
  const nestedDependency = path.join(
    installedDirectory(root, ENGINE_PACKAGES[3]),
    "node_modules",
    "zod",
    "package.json",
  );
  mkdirSync(path.dirname(nestedDependency), { recursive: true });
  writeFileSync(nestedDependency, '{"name":"zod"}\n');
  const pack = path.join(root, LOCAL_ENGINE_DIRECTORY);
  writePack(pack, { dirty: true });

  const manifest = installLocalEngine({
    appRoot: root,
    packDir: pack,
    pins: PINS,
    yantraRoot: "/work/doc-yantra",
  });

  assert.equal(manifest.commit, COMMIT);
  for (const [file, contents] of storeBefore) {
    assert.equal(readFileSync(path.join(store, file), "utf8"), contents);
  }
  for (const name of ENGINE_PACKAGES) {
    const directory = installedDirectory(root, name);
    assert.deepEqual(packageState(directory), { local: COMMIT });
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")),
      { name, version: VERSION },
    );
    assert.equal(
      readFileSync(path.join(directory, "index.cjs"), "utf8"),
      `module.exports = ${JSON.stringify(`local ${name}`)};\n`,
    );
    const marker = JSON.parse(
      readFileSync(path.join(directory, LOCAL_ENGINE_MARKER), "utf8"),
    );
    assert.equal(marker.commit, COMMIT);
    assert.equal(marker.dirty, true);
    assert.equal(marker.version, VERSION);
    assert.equal(marker.source, "/work/doc-yantra");
    assert.equal(
      marker.integrity,
      manifest.packages.find((entry) => entry.name === name)?.integrity,
    );
  }
  // A dependency pnpm nested under a release folder moves with the swap.
  assert.equal(readFileSync(nestedDependency, "utf8"), '{"name":"zod"}\n');
  assert.equal(existsSync(path.join(pack, "unpacked")), false);
  assert.deepEqual(
    formatEngineStatus(root).lines,
    ENGINE_PACKAGES.map(
      (name) => `${name}: local ${COMMIT} (with uncommitted changes)`,
    ),
  );
});

test("a refused swap leaves the installed packages untouched", (t) => {
  const root = makeScratch(t);
  writeApp(root);
  const pack = path.join(root, LOCAL_ENGINE_DIRECTORY);
  writePack(pack, { version: "0.0.29" });
  assert.throws(
    () =>
      installLocalEngine({
        appRoot: root,
        packDir: pack,
        pins: PINS,
        yantraRoot: "/work/doc-yantra",
      }),
    /the app pins 0\.0\.28/u,
  );
  for (const name of ENGINE_PACKAGES) {
    assert.equal(packageState(installedDirectory(root, name)), "release");
  }
  assert.deepEqual(formatEngineStatus(root), {
    ok: true,
    lines: ENGINE_PACKAGES.map((name) => `${name}: release ${VERSION}`),
  });
});

test("engine:local clears its output folder before pack-local.sh runs", (t) => {
  const root = makeScratch(t);
  writeApp(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      dependencies: {
        [ENGINE_PACKAGES[3]]: VERSION,
        [ENGINE_PACKAGES[0]]: VERSION,
      },
    }),
  );
  writeFileSync(
    path.join(root, "pnpm-lock.yaml"),
    `packages:\n\n${ENGINE_PACKAGES.map((name) => `  '${name}@${VERSION}':\n    resolution: {integrity: sha512-AA==}\n`).join("\n")}`,
  );
  const yantraRoot = path.join(root, "doc-yantra");
  mkdirSync(path.join(yantraRoot, "scripts"), { recursive: true });
  writeFileSync(path.join(yantraRoot, "scripts", "pack-local.sh"), "");
  const outDirectory = path.join(root, LOCAL_ENGINE_DIRECTORY);
  mkdirSync(outDirectory, { recursive: true });
  writeFileSync(path.join(outDirectory, "stale.tgz"), "left from an old run");

  const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
  swapInLocalEngine({
    appRoot: root,
    yantraRoot,
    log: () => {},
    runCommand: (command: string, args: string[], { cwd }: { cwd: string }) => {
      calls.push({ command, args, cwd });
      assert.equal(existsSync(args[1]), false, "the out-dir must be missing");
      writePack(args[1]);
      return 0;
    },
  });

  assert.deepEqual(calls, [
    {
      command: "bash",
      args: [path.join(yantraRoot, "scripts", "pack-local.sh"), outDirectory],
      cwd: yantraRoot,
    },
  ]);
  for (const name of ENGINE_PACKAGES) {
    assert.deepEqual(packageState(installedDirectory(root, name)), {
      local: COMMIT,
    });
  }
});

test("engine:local stops before touching node_modules when pack-local.sh fails", (t) => {
  const root = makeScratch(t);
  writeApp(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      dependencies: {
        [ENGINE_PACKAGES[3]]: VERSION,
        [ENGINE_PACKAGES[0]]: VERSION,
      },
    }),
  );
  writeFileSync(
    path.join(root, "pnpm-lock.yaml"),
    ENGINE_PACKAGES.map((name) => `  '${name}@${VERSION}':\n`).join("\n"),
  );
  const yantraRoot = path.join(root, "doc-yantra");
  mkdirSync(path.join(yantraRoot, "scripts"), { recursive: true });
  writeFileSync(path.join(yantraRoot, "scripts", "pack-local.sh"), "");
  assert.throws(
    () =>
      swapInLocalEngine({
        appRoot: root,
        yantraRoot,
        log: () => {},
        runCommand: () => 2,
      }),
    /pack-local\.sh failed \(exit 2\); node_modules was not changed/u,
  );
  for (const name of ENGINE_PACKAGES) {
    assert.equal(packageState(installedDirectory(root, name)), "release");
  }
  assert.throws(
    () =>
      swapInLocalEngine({
        appRoot: root,
        yantraRoot: path.join(root, "missing"),
        log: () => {},
        runCommand: () => 0,
      }),
    /pack-local\.sh not found/u,
  );
});

test("engine:release deletes the four folders and reinstalls the lockfile's release", (t) => {
  const root = makeScratch(t);
  writeApp(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      dependencies: {
        [ENGINE_PACKAGES[3]]: VERSION,
        [ENGINE_PACKAGES[0]]: VERSION,
      },
    }),
  );
  writeFileSync(
    path.join(root, "pnpm-lock.yaml"),
    ENGINE_PACKAGES.map((name) => `  '${name}@${VERSION}':\n`).join("\n"),
  );
  const pack = path.join(root, LOCAL_ENGINE_DIRECTORY);
  writePack(pack);
  installLocalEngine({
    appRoot: root,
    packDir: pack,
    pins: PINS,
    yantraRoot: "/work/doc-yantra",
  });

  const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
  restoreReleaseEngine({
    appRoot: root,
    log: () => {},
    runCommand: (command: string, args: string[], { cwd }: { cwd: string }) => {
      calls.push({ command, args, cwd });
      for (const name of ENGINE_PACKAGES) {
        const directory = installedDirectory(root, name);
        assert.equal(existsSync(directory), false, `${name} must be deleted`);
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, "package.json"),
          JSON.stringify({ name, version: VERSION }),
        );
      }
      return 0;
    },
  });

  assert.deepEqual(calls, [
    { command: "pnpm", args: [...RELEASE_INSTALL_ARGUMENTS], cwd: root },
  ]);
  assert.deepEqual(
    [...RELEASE_INSTALL_ARGUMENTS],
    ["install", "--frozen-lockfile", "--no-optimistic-repeat-install"],
  );
  assert.equal(existsSync(pack), false);
  assert.deepEqual(formatEngineStatus(root), {
    ok: true,
    lines: ENGINE_PACKAGES.map((name) => `${name}: release ${VERSION}`),
  });

  assert.throws(
    () =>
      restoreReleaseEngine({
        appRoot: root,
        log: () => {},
        runCommand: () => 1,
      }),
    /pnpm install failed \(exit 1\)/u,
  );
});

test("engine:status reports a missing package and a mixed install", (t) => {
  const root = makeScratch(t);
  writeApp(root);
  writeFileSync(
    path.join(
      installedDirectory(root, ENGINE_PACKAGES[1]),
      LOCAL_ENGINE_MARKER,
    ),
    JSON.stringify({ commit: COMMIT, dirty: false }),
  );
  rmSync(installedDirectory(root, ENGINE_PACKAGES[2]), { recursive: true });
  const status = formatEngineStatus(root);
  assert.equal(status.ok, false);
  assert.deepEqual(status.lines.slice(0, 4), [
    `${ENGINE_PACKAGES[0]}: release ${VERSION}`,
    `${ENGINE_PACKAGES[1]}: local ${COMMIT}`,
    `${ENGINE_PACKAGES[2]}: missing (run pnpm engine:release)`,
    `${ENGINE_PACKAGES[3]}: release ${VERSION}`,
  ]);
  assert.match(status.lines[4] ?? "", /not from the same build/u);
});

test("readAppPins reads the app's exact engine pins", () => {
  assert.deepEqual(readAppPins(process.cwd()), PINS);
});

test("readAppPins counts versions, not lockfile keys", (t) => {
  const root = makeScratch(t);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      dependencies: {
        [ENGINE_PACKAGES[3]]: VERSION,
        [ENGINE_PACKAGES[0]]: VERSION,
      },
    }),
  );
  // A package with dependencies has the same key under packages: and
  // snapshots:.
  const keys = ENGINE_PACKAGES.map((name) => `  '${name}@${VERSION}':\n`);
  const lockfile = `packages:\n${keys.join("")}\nsnapshots:\n${keys.join("")}`;
  writeFileSync(path.join(root, "pnpm-lock.yaml"), lockfile);
  assert.deepEqual(readAppPins(root), PINS);

  writeFileSync(
    path.join(root, "pnpm-lock.yaml"),
    `${lockfile}  '${ENGINE_PACKAGES[1]}@0.0.27':\n`,
  );
  assert.throws(
    () => readAppPins(root),
    /must lock exactly one version of .+doc-yantra; it locks 0\.0\.27, 0\.0\.28/u,
  );
});

test("parseEngineArguments accepts the three commands and the --yantra path", () => {
  const appRoot = path.join(path.sep, "work", "doc-kosha");
  assert.deepEqual(parseEngineArguments(["local"], appRoot), {
    command: "local",
    yantraRoot: path.join(path.sep, "work", "doc-yantra"),
  });
  assert.deepEqual(
    parseEngineArguments(["local", "--yantra", "/elsewhere/yantra"], appRoot),
    { command: "local", yantraRoot: path.resolve("/elsewhere/yantra") },
  );
  assert.deepEqual(
    parseEngineArguments(["local", "--", "--yantra=../other"], appRoot),
    { command: "local", yantraRoot: path.join(path.sep, "work", "other") },
  );
  assert.deepEqual(parseEngineArguments(["release"], appRoot), {
    command: "release",
  });
  assert.deepEqual(parseEngineArguments(["status"], appRoot), {
    command: "status",
  });
  assert.throws(
    () => parseEngineArguments(["local", "--yantra"], appRoot),
    /--yantra needs a path/u,
  );
  assert.throws(
    () => parseEngineArguments(["local", "--fast"], appRoot),
    /Unknown engine:local argument: --fast/u,
  );
  assert.throws(
    () => parseEngineArguments(["release", "now"], appRoot),
    /engine:release takes no arguments/u,
  );
  assert.throws(() => parseEngineArguments([], appRoot), /Usage/u);
});
