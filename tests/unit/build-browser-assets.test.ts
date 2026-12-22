import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { verifyBrowserAssets } from "../../scripts/verify-engine-build-artifact.mjs";

// Sprint 3 (DK-70), fix round 9, finding 1: on staging, /pdfjs/* answered
// 404 and every PDF and converted Office preview failed. pnpm skips a
// `pre<name>` hook when the script's own text contains `pre<name>`, and since
// 00956b5 `build` contained `premium.mjs prebuild`, so the `prebuild` hook
// that copied public/pdfjs/ and public/wasm/ never ran in the hosted
// `pnpm build`. Both folders are gitignored, so a clean checkout had neither.
//
// These tests pin that every build script copies both folders itself, before
// `next build`, without relying on the hook, and that the hosted build's
// final check (scripts/verify-engine-build-artifact.mjs) fails when the
// browser viewer assets are missing.

const COPY_STEPS = [
  "node scripts/prepare-engine-assets.mjs",
  "node scripts/sync-pdfjs-assets.mjs",
] as const;

type Scripts = Record<string, string>;
const scripts = (): Scripts =>
  (
    JSON.parse(
      readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
    ) as {
      scripts: Scripts;
    }
  ).scripts;

/** The `&&`-separated commands of one script, trimmed. */
const commandsOf = (script: string): string[] =>
  script.split("&&").map((command) => command.trim());

/**
 * pnpm 11's rule (`getRunScriptStages`): the `pre<name>` hook runs only when
 * it exists and the script's own text does not contain `pre<name>`.
 */
const pnpmRunsPreHook = (all: Scripts, name: string): boolean =>
  Boolean(all[`pre${name}`]) && !all[name].includes(`pre${name}`);

/** Why a build script would not copy the browser assets by itself, or null. */
const missingOwnCopySteps = (script: string): string | null => {
  const commands = commandsOf(script);
  const nextBuild = commands.findIndex((command) =>
    /(^|\s)next build(\s|$)/.test(command),
  );
  if (nextBuild < 0) return "it runs no `next build`";
  for (const step of COPY_STEPS) {
    const at = commands.indexOf(step);
    if (at < 0) return `it does not run \`${step}\` itself`;
    if (at > nextBuild) return `it runs \`${step}\` after \`next build\``;
  }
  return null;
};

test("pnpm build, build:staging and build:production copy the viewer assets themselves, before next build", () => {
  const all = scripts();
  for (const name of ["build", "build:staging", "build:production"]) {
    assert.ok(all[name], `package.json has a "${name}" script`);
    assert.equal(
      missingOwnCopySteps(all[name]),
      null,
      `"${name}": ${missingOwnCopySteps(all[name])}`,
    );
  }
});

test("the check refuses the round 9 cause: a build that relies on the prebuild hook pnpm skips", () => {
  // `build` as it was from 00956b5 to cb3726b, with the hook beside it.
  const broken: Scripts = {
    prebuild: COPY_STEPS.join(" && "),
    build: "node scripts/premium.mjs prebuild && next build --webpack",
  };
  assert.equal(pnpmRunsPreHook(broken, "build"), false, "pnpm skips the hook");
  assert.match(
    missingOwnCopySteps(broken.build) ?? "",
    /does not run `node scripts\/prepare-engine-assets\.mjs` itself/,
  );
  // A bare build that leaves the copy to the hook is refused too.
  assert.match(
    missingOwnCopySteps("next build --webpack") ?? "",
    /does not run/,
  );
  // Copying after the build is too late for the build output.
  assert.match(
    missingOwnCopySteps(`next build --webpack && ${COPY_STEPS.join(" && ")}`) ??
      "",
    /after `next build`/,
  );
});

const makePublic = (t: TestContext): string => {
  const parent = path.join(process.cwd(), "tmp");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, "browser-assets-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const publicDirectory = path.join(directory, "public");
  for (const file of [
    "pdfjs/pdf.worker.min.mjs",
    "pdfjs/pdf_viewer.css",
    "wasm/pdf_core_wasm.js",
    "wasm/pdf_core_wasm_bg.wasm",
    "pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap",
    "pdfjs/standard_fonts/FoxitSans.pfb",
    "pdfjs/wasm/openjpeg.wasm",
    "pdfjs/images/loading-icon.gif",
  ]) {
    mkdirSync(path.dirname(path.join(publicDirectory, file)), {
      recursive: true,
    });
    writeFileSync(path.join(publicDirectory, file), "x");
  }
  return publicDirectory;
};

test("verifyBrowserAssets passes a complete public/ and names what it checked", (t) => {
  const result = verifyBrowserAssets({ publicDirectory: makePublic(t) });
  assert.deepEqual(result.files, [
    "public/pdfjs/pdf.worker.min.mjs",
    "public/pdfjs/pdf_viewer.css",
    "public/wasm/pdf_core_wasm.js",
    "public/wasm/pdf_core_wasm_bg.wasm",
  ]);
  assert.deepEqual(result.directories, [
    "public/pdfjs/cmaps/",
    "public/pdfjs/standard_fonts/",
    "public/pdfjs/wasm/",
    "public/pdfjs/images/",
  ]);
});

test("verifyBrowserAssets fails a public/ without the copied folders, as a clean checkout built without them", (t) => {
  const publicDirectory = path.join(makePublic(t), "..", "empty-public");
  mkdirSync(publicDirectory);
  assert.throws(
    () => verifyBrowserAssets({ publicDirectory }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      for (const name of [
        "public/pdfjs/pdf.worker.min.mjs",
        "public/pdfjs/pdf_viewer.css",
        "public/wasm/pdf_core_wasm.js",
        "public/wasm/pdf_core_wasm_bg.wasm",
        "public/pdfjs/cmaps/",
        "public/pdfjs/standard_fonts/",
        "public/pdfjs/wasm/",
        "public/pdfjs/images/",
      ]) {
        assert.ok(
          message.includes(name),
          `the message names ${name}: ${message}`,
        );
      }
      assert.match(message, /pnpm build/);
      return true;
    },
  );
});

test("verifyBrowserAssets fails one missing file, an empty folder and a folder in a file's place", async (t) => {
  await t.test("missing worker", (st) => {
    const publicDirectory = makePublic(st);
    rmSync(path.join(publicDirectory, "pdfjs/pdf.worker.min.mjs"));
    assert.throws(
      () => verifyBrowserAssets({ publicDirectory }),
      /missing: public\/pdfjs\/pdf\.worker\.min\.mjs\./,
    );
  });
  await t.test("empty standard_fonts", (st) => {
    const publicDirectory = makePublic(st);
    rmSync(path.join(publicDirectory, "pdfjs/standard_fonts"), {
      recursive: true,
    });
    mkdirSync(path.join(publicDirectory, "pdfjs/standard_fonts"));
    assert.throws(
      () => verifyBrowserAssets({ publicDirectory }),
      /missing: public\/pdfjs\/standard_fonts\/\./,
    );
  });
  await t.test("a folder named like the wasm file", (st) => {
    const publicDirectory = makePublic(st);
    rmSync(path.join(publicDirectory, "wasm/pdf_core_wasm_bg.wasm"));
    mkdirSync(path.join(publicDirectory, "wasm/pdf_core_wasm_bg.wasm"));
    assert.throws(
      () => verifyBrowserAssets({ publicDirectory }),
      /missing: public\/wasm\/pdf_core_wasm_bg\.wasm\./,
    );
  });
});
