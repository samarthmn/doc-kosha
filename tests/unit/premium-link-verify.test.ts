import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  PREMIUM_DIRECTORY,
  PremiumError,
  linkPremium,
  parseLinkArguments,
  premiumStatus,
  readPremiumSettings,
  revisionMatchesRef,
  unlinkPremium,
  verifyPremium,
} from "../../scripts/premium.mjs";
import { EXTENSION_API_VERSION } from "../../packages/extension-api/src/index";

// Sprint 3 (DK-70), tasks 1 and 2: pnpm premium:link / status / unlink and
// premium:verify, run against a scratch app folder so the real checkout is
// never touched.

const SAMPLE_BUILT = path.join(
  process.cwd(),
  "tests",
  "fixtures",
  "sample-addon",
  "prebuilt",
);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const makeScratch = (t: TestContext) => {
  const parent = path.join(process.cwd(), "tmp");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, "premium-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const appRoot = path.join(directory, "app");
  const apiDir = path.join(appRoot, "packages", "extension-api", "src");
  mkdirSync(apiDir, { recursive: true });
  writeFileSync(
    path.join(apiDir, "index.ts"),
    `export const EXTENSION_API_VERSION = ${EXTENSION_API_VERSION};\n`,
  );
  return { directory, appRoot };
};

/** A copy of the sample add-on's built files with a changed manifest. */
const builtCopy = (
  directory: string,
  name: string,
  manifest: Record<string, unknown> = {},
) => {
  const target = path.join(directory, name);
  cpSync(SAMPLE_BUILT, target, { recursive: true });
  const manifestPath = path.join(target, "dockosha-addon.json");
  const current = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ ...current, ...manifest }));
  return target;
};

/** Build settings only; the scripts read nothing else from the env. */
const envOf = (values: Record<string, string>) =>
  values as unknown as NodeJS.ProcessEnv;

const noBuild = () => {
  throw new Error("a built folder must not be built again");
};

test("link copies the built files, status reports them, unlink removes them", (t) => {
  const { directory, appRoot } = makeScratch(t);
  const built = builtCopy(directory, "built");
  const manifest = linkPremium({
    appRoot,
    sourceRoot: built,
    runCommand: noBuild,
    log: () => {},
  });
  assert.equal(manifest.id, "sample");
  const premiumRoot = path.join(appRoot, PREMIUM_DIRECTORY);
  for (const file of ["server.js", "client.js", "dockosha-addon.json"]) {
    assert.ok(existsSync(path.join(premiumRoot, file)), file);
  }
  const status = premiumStatus({ appRoot });
  assert.equal(status.ok, true);
  assert.equal(status.linked, true);
  assert.match(status.lines.join("\n"), /sample revision sample-1/);
  assert.match(status.lines.join("\n"), /features sample_feature/);

  assert.equal(unlinkPremium({ appRoot }), true);
  assert.equal(existsSync(premiumRoot), false);
  const after = premiumStatus({ appRoot });
  assert.equal(after.linked, false);
  assert.match(after.lines[0], /standalone/);
  assert.equal(unlinkPremium({ appRoot }), false);
});

test("a build for another extension API is refused and leaves the current link", (t) => {
  const { directory, appRoot } = makeScratch(t);
  linkPremium({
    appRoot,
    sourceRoot: builtCopy(directory, "good"),
    runCommand: noBuild,
    log: () => {},
  });
  const wrong = builtCopy(directory, "wrong", {
    apiVersion: EXTENSION_API_VERSION + 1,
    revision: "other",
  });
  assert.throws(
    () =>
      linkPremium({
        appRoot,
        sourceRoot: wrong,
        runCommand: noBuild,
        log: () => {},
      }),
    (error: unknown) =>
      error instanceof PremiumError &&
      error.message.includes(`extension API ${EXTENSION_API_VERSION + 1}`),
  );
  assert.match(premiumStatus({ appRoot }).lines[0], /revision sample-1/);
});

test("a folder without built files, or with a missing entry file, is refused", (t) => {
  const { directory, appRoot } = makeScratch(t);
  const empty = path.join(directory, "empty");
  mkdirSync(empty);
  assert.throws(
    () =>
      linkPremium({
        appRoot,
        sourceRoot: empty,
        runCommand: noBuild,
        log: () => {},
      }),
    PremiumError,
  );
  const missing = builtCopy(directory, "missing");
  rmSync(path.join(missing, "client.js"));
  assert.throws(
    () =>
      linkPremium({
        appRoot,
        sourceRoot: missing,
        runCommand: noBuild,
        log: () => {},
      }),
    /client\.js is missing/,
  );
  assert.equal(existsSync(path.join(appRoot, PREMIUM_DIRECTORY)), false);
});

test("a checkout with a build script is built first; a failed build links nothing", (t) => {
  const { directory, appRoot } = makeScratch(t);
  const checkout = path.join(directory, "checkout");
  mkdirSync(checkout);
  writeFileSync(
    path.join(checkout, "package.json"),
    JSON.stringify({ scripts: { build: "true" } }),
  );
  const calls: string[] = [];
  assert.throws(
    () =>
      linkPremium({
        appRoot,
        sourceRoot: checkout,
        runCommand: (command, args) => {
          calls.push([command, ...args].join(" "));
          return 1;
        },
        log: () => {},
      }),
    /build failed \(exit 1\)/,
  );
  assert.deepEqual(calls, ["pnpm run build"]);
  assert.equal(existsSync(path.join(appRoot, PREMIUM_DIRECTORY)), false);

  linkPremium({
    appRoot,
    sourceRoot: checkout,
    runCommand: () => {
      cpSync(SAMPLE_BUILT, path.join(checkout, "dist"), { recursive: true });
      return 0;
    },
    log: () => {},
  });
  assert.equal(premiumStatus({ appRoot }).ok, true);
});

test("link arguments: --path, --no-build, and unknown options", () => {
  assert.deepEqual(parseLinkArguments(["--path", "x", "--no-build"], "/app"), {
    sourceRoot: path.resolve("/app", "x"),
    build: false,
  });
  assert.throws(() => parseLinkArguments(["--path"], "/app"), PremiumError);
  assert.throws(() => parseLinkArguments(["--force"], "/app"), PremiumError);
});

test("verify: a standalone build is allowed unless the add-on is required", (t) => {
  const { appRoot } = makeScratch(t);
  assert.equal(verifyPremium({ appRoot, env: envOf({}) }).ok, true);
  assert.equal(
    verifyPremium({ appRoot, env: envOf({ DOCKOSHA_PREMIUM_REQUIRED: "0" }) })
      .ok,
    true,
  );
  assert.throws(
    () => readPremiumSettings(envOf({ DOCKOSHA_PREMIUM_REQUIRED: "yes" })),
    PremiumError,
  );
});

test("verify with the add-on required: missing, no ref, wrong version, wrong revision, right one", (t) => {
  const { directory, appRoot } = makeScratch(t);
  const required = (ref?: string) =>
    envOf({
      DOCKOSHA_PREMIUM_REQUIRED: "1",
      ...(ref ? { DOCKOSHA_PREMIUM_REF: ref } : {}),
    });

  const noRef = verifyPremium({ appRoot, env: required() });
  assert.equal(noRef.ok, false);
  assert.match(noRef.lines.join("\n"), /DOCKOSHA_PREMIUM_REF is not set/);
  assert.match(noRef.lines.join("\n"), /stopped before compiling/);

  const missing = verifyPremium({ appRoot, env: required(COMMIT) });
  assert.equal(missing.ok, false);
  assert.match(missing.lines.join("\n"), /no add-on is linked/);

  linkPremium({
    appRoot,
    sourceRoot: builtCopy(directory, "at-commit", { revision: COMMIT }),
    runCommand: noBuild,
    log: () => {},
  });
  assert.equal(verifyPremium({ appRoot, env: required(COMMIT) }).ok, true);
  assert.equal(
    verifyPremium({ appRoot, env: required(COMMIT.slice(0, 7)) }).ok,
    true,
  );

  const wrongRevision = verifyPremium({
    appRoot,
    env: required("fedcba9876543210fedcba9876543210fedcba98"),
  });
  assert.equal(wrongRevision.ok, false);
  assert.match(wrongRevision.lines.join("\n"), /has revision 0123456/);

  // A branch name cannot be checked against a linked (not fetched) build.
  const branch = verifyPremium({ appRoot, env: required("staging") });
  assert.equal(branch.ok, false);
  assert.match(branch.lines.join("\n"), /names a branch or tag/);

  // The app moves to a new extension API: the old build is refused.
  writeFileSync(
    path.join(appRoot, "packages", "extension-api", "src", "index.ts"),
    `export const EXTENSION_API_VERSION = ${EXTENSION_API_VERSION + 1};\n`,
  );
  const wrongVersion = verifyPremium({ appRoot, env: required(COMMIT) });
  assert.equal(wrongVersion.ok, false);
  assert.match(
    wrongVersion.lines.join("\n"),
    new RegExp(
      `extension API ${EXTENSION_API_VERSION} .*API ${EXTENSION_API_VERSION + 1}`,
    ),
  );
});

test("revision matching: a full commit, its prefix, or the ref a fetch resolved", () => {
  assert.equal(
    revisionMatchesRef({ revision: COMMIT, ref: COMMIT, record: null }),
    true,
  );
  assert.equal(
    revisionMatchesRef({
      revision: COMMIT,
      ref: COMMIT.slice(0, 10).toUpperCase(),
      record: null,
    }),
    true,
  );
  assert.equal(
    revisionMatchesRef({
      revision: COMMIT,
      ref: COMMIT.slice(0, 6),
      record: null,
    }),
    false,
  );
  assert.equal(
    revisionMatchesRef({
      revision: COMMIT,
      ref: "staging",
      record: { mode: "fetch", ref: "staging", commit: COMMIT } as never,
    }),
    true,
  );
  assert.equal(
    revisionMatchesRef({
      revision: COMMIT,
      ref: "staging",
      record: { mode: "link", ref: "staging", commit: COMMIT } as never,
    }),
    false,
  );
});
