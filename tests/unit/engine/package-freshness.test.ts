import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { getEngineProvider } from "./provider";

const ADAPTER = "@samarthmn/dockosha-provider-docyantra";
const FONTS = "@samarthmn/doc-yantra-fonts";
const ENGINES = ["@samarthmn/doc-yantra", "@samarthmn/doc-yantra-office"];
const VERSION = "0.0.30";
// The four 0.0.30 integrity values, each equal to
// `npm view <package>@0.0.30 dist.integrity` on npmjs.com for the package it
// is keyed by, so a lockfile change can never swap the released bytes.
const LOCKED_INTEGRITY: Record<string, string> = {
  [ADAPTER]:
    "sha512-HQK4NS8astoKBFbD+YqdsH4dckMXx5YDUehrg0GhChkvXIoLyL9c0fLwTbXv4iOm7+Tu+b0+7iD4Toh9auFWOQ==",
  [FONTS]:
    "sha512-0Px4sD427XfiOOnrcFB5DdXOm4iaYdS1G+Vvs21wMXJ+WevQX722JSpSk9JwPcpcJ96mVrKF+IkiZyxOdYXXLw==",
  [ENGINES[0]]:
    "sha512-fzJf8wb5smnGcgjUy7TZYj+HAakJKMkd+YWbI0uSErn+eTR5/ZiISK6shXji+JKFSxICiIYDnM7Mz78D4B7yfw==",
  [ENGINES[1]]:
    "sha512-87HuQ/hdfeDkO/b1FB8a1SCt95W24EONho9sRbtr0j6GlnX9brkDPw4STbz0WZAhF1JyW0utD1MH5n65um4iug==",
};
const NPMJS_REGISTRY = "https://registry.npmjs.org/";
// Built from parts so that this file never names the retired registry or its
// token itself; the repository-wide search for them must find only history.
const GITHUB_PACKAGES_HOST = ["npm", "pkg", "github", "com"].join(".");
const SCOPE = "@" + "samarthmn";
const requireCjs = createRequire(import.meta.url);
type WorkflowStep = {
  env?: Record<string, string>;
  run?: string;
  uses?: string;
  with?: Record<string, string | boolean>;
};
type WorkflowJob = {
  environment?: string;
  if?: string;
  name?: string;
  needs?: string;
  steps: WorkflowStep[];
};
type ParsedWorkflow = {
  jobs: Record<string, WorkflowJob>;
  on: {
    workflow_dispatch: {
      inputs: { run_maintainer_engine: { type: string } };
    };
  };
};
// The checks every pull request runs (DK-10). They run code from forks, so
// they are held to the same pins as every other job.
const PULL_REQUEST_CHECKS = [
  "Lint",
  "Typecheck",
  "Unit tests",
  "Build",
  "E2E 1 of 2",
  "E2E 2 of 2",
];

const readPackage = (name: string) => {
  const manifestPath = requireCjs.resolve(`${name}/package.json`);
  return {
    directory: path.dirname(manifestPath),
    value: JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >,
  };
};

test("the installed adapter and engine packages are the fixed production release", () => {
  const adapter = readPackage(ADAPTER);
  assert.equal(adapter.value.name, ADAPTER);
  assert.equal(adapter.value.version, VERSION);
  assert.equal(adapter.value.providerId, "docyantra");
  assert.equal(getEngineProvider().id, "docyantra");

  const dependencies = adapter.value.dependencies as Record<string, unknown>;
  assert.equal(dependencies[ENGINES[0]], VERSION);
  assert.equal(dependencies[ENGINES[1]], VERSION);
  assert.equal(readPackage(ENGINES[0]).value.version as string, VERSION);
  assert.equal(readPackage(ENGINES[1]).value.version as string, VERSION);
});

test("the mandatory font package is installed and manifest-backed", () => {
  const fonts = readPackage(FONTS);
  assert.equal(fonts.value.version, VERSION);
  const manifestPath = path.join(fonts.directory, "fonts", "manifest.json");
  assert.equal(existsSync(manifestPath), true);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    fonts?: Array<{ file?: string }>;
  };
  assert.ok(manifest.fonts?.length);
  assert.ok(
    existsSync(
      path.join(fonts.directory, "fonts", manifest.fonts[0].file ?? ""),
    ),
  );
});

test("DocKosha records exact registry-style engine dependencies", () => {
  const packageValue = JSON.parse(
    readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
  ) as { dependencies: Record<string, string> };
  assert.equal(packageValue.dependencies[ADAPTER], VERSION);
  assert.equal(packageValue.dependencies[FONTS], VERSION);

  const lockfile = readFileSync(
    path.join(process.cwd(), "pnpm-lock.yaml"),
    "utf8",
  );
  assert.equal(
    lockfile.includes(
      `'@samarthmn/dockosha-provider-docyantra':\n        specifier: ${VERSION}`,
    ),
    true,
  );
  assert.equal(
    lockfile.includes(
      `'@samarthmn/doc-yantra-fonts':\n        specifier: ${VERSION}`,
    ),
    true,
  );
  assert.doesNotMatch(
    lockfile,
    /(?:^|[\n ])(?:file:|link:|workspace:|localhost)(?:[^A-Za-z]|$)/u,
  );
  assert.equal(
    lockfile.includes(GITHUB_PACKAGES_HOST),
    false,
    "no lockfile entry may resolve from GitHub Packages",
  );
  for (const name of [ADAPTER, FONTS, ...ENGINES]) {
    const marker = `  '${name}@${VERSION}':\n`;
    const entry = lockfile.split(marker)[1]?.split("\n\n")[0];
    assert.ok(entry, `Missing registry metadata for ${name}`);
    assert.equal(
      entry.match(/integrity: (sha512-[A-Za-z0-9+/]+={0,2})/u)?.[1],
      LOCKED_INTEGRITY[name],
      `${name} must keep the integrity released on npmjs.com`,
    );
    const tarball = entry.match(/tarball: ([^,}\s]+)/u)?.[1];
    if (tarball !== undefined) {
      assert.ok(
        tarball.startsWith(NPMJS_REGISTRY),
        `${name} must resolve from npmjs.com, not ${tarball}`,
      );
      const url = new URL(tarball);
      assert.equal(url.username, "");
      assert.equal(url.password, "");
    }
  }
});

test("the engine scope installs from npmjs.com with no registry login", () => {
  const workspace = readFileSync(
    path.join(process.cwd(), "pnpm-workspace.yaml"),
    "utf8",
  );
  const registries = workspace.split(/^registries:\n/mu)[1]?.split(/^\S/mu)[0];
  assert.ok(registries, "pnpm-workspace.yaml must list its registries");
  assert.deepEqual(
    registries
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    [`default: ${NPMJS_REGISTRY}`, `"${SCOPE}": ${NPMJS_REGISTRY}`],
  );
  assert.equal(workspace.includes(GITHUB_PACKAGES_HOST), false);
});

test("maintainer engine CI is manual, default-branch-only, and environment-protected", () => {
  const workflow = JSON.parse(
    readFileSync(
      path.join(process.cwd(), ".github", "workflows", "ci.yml"),
      "utf8",
    ),
  ) as ParsedWorkflow;
  const publicSource = workflow.jobs["public-source"];
  const publicRuns = publicSource.steps
    .map((step: { run?: string }) => step.run ?? "")
    .join("\n");
  assert.equal(
    workflow.on.workflow_dispatch.inputs.run_maintainer_engine.type,
    "boolean",
  );
  assert.equal(publicSource.steps[2]!.env!.GITLEAKS_VERSION, "8.30.1");
  assert.match(publicRuns, /sha256sum --check --strict/u);
  assert.match(publicRuns, /node scripts\/run-gitleaks\.mjs/u);
  const privateChecks = workflow.jobs["private-engine-checks"];
  const privateE2e = workflow.jobs["private-engine-e2e"];
  assert.equal(privateChecks.environment, "maintainer-engine-ci");
  assert.match(privateChecks.if!, /workflow_dispatch.*default_branch/u);
  assert.equal(privateE2e.needs, "private-engine-checks");
  // The engine packages come from npmjs.com like every other dependency, so
  // the maintainer jobs need no registry setup and no token.
  for (const job of [privateChecks, privateE2e]) {
    const setupNode = job.steps[2]!;
    const install = job.steps[3]!;
    assert.match(setupNode.uses!, /^actions\/setup-node@/u);
    assert.equal(setupNode.with!["registry-url"], undefined);
    assert.equal(install.env?.NODE_AUTH_TOKEN, undefined);
    assert.equal(install.env, undefined);
    assert.equal(
      install.run,
      "pnpm install --frozen-lockfile --ignore-scripts",
    );
  }
});

test("CI actions use immutable upstream commit pins", () => {
  const workflow = JSON.parse(
    readFileSync(
      path.join(process.cwd(), ".github", "workflows", "ci.yml"),
      "utf8",
    ),
  ) as Pick<ParsedWorkflow, "jobs">;
  const jobs = Object.values(workflow.jobs);
  for (const name of PULL_REQUEST_CHECKS) {
    const job = jobs.find((candidate) => candidate.name === name);
    assert.ok(job, `ci.yml has no job named ${name}`);
    assert.ok(
      job.steps.some((step) => step.uses?.startsWith("actions/checkout@")),
      `${name} must check out the source with a pinned action`,
    );
  }
  const actionReferences = jobs.flatMap((job) =>
    job.steps
      .map((step) => step.uses)
      .filter(
        (reference): reference is string => typeof reference === "string",
      ),
  );
  assert.ok(actionReferences.length > 0);
  const pinsByAction = new Map<string, Set<string>>();
  for (const reference of actionReferences) {
    assert.match(
      reference,
      /^[^@\s]+@[0-9a-f]{40}$/u,
      "CI action is not pinned to a full commit SHA: " + reference,
    );
    const [action, pin] = reference.split("@") as [string, string];
    pinsByAction.set(action, (pinsByAction.get(action) ?? new Set()).add(pin));
  }
  // One reviewed commit per action across the workflow, so a new job reuses
  // the pins already in the file instead of introducing an unreviewed one.
  for (const [action, pins] of pinsByAction) {
    assert.equal(
      pins.size,
      1,
      `${action} is pinned to more than one commit: ${[...pins].join(", ")}`,
    );
  }
});
