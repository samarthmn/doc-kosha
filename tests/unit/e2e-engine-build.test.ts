import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINE_PACKAGE_NAMES,
  LOCAL_ENGINE_MARKER_FILE,
  sprint2EngineSkipReason,
} from "../e2e/helpers/engineBuild";
import {
  ENGINE_PACKAGES,
  LOCAL_ENGINE_MARKER,
} from "../../scripts/local-engine.mjs";

// Owner's decision 2 (Sprint 2): `engine-sprint-2-files.spec.ts` skips with a
// clear message on an engine release that cannot open the Sprint 2 files,
// and runs in full on the local Sprint 2 engine build or a later release.

const release = (version: string) => ({ state: "release" as const, version });
const local = (commit: string) => ({
  state: "local" as const,
  commit,
  version: "0.0.28",
});

test("release 0.0.28 skips, with a message that names the version and the way out", () => {
  const reason = sprint2EngineSkipReason([
    release("0.0.28"),
    release("0.0.28"),
  ]);
  assert.ok(reason);
  assert.match(reason, /release 0\.0\.28/);
  assert.match(reason, /cannot open the Sprint 2/);
  assert.match(reason, /pnpm engine:local/);
});

test("older releases skip too", () => {
  assert.ok(sprint2EngineSkipReason([release("0.0.9")]));
  assert.ok(sprint2EngineSkipReason([release("0.0.27")]));
});

test("the local Sprint 2 build runs in full", () => {
  assert.equal(
    sprint2EngineSkipReason([local("594f78c"), local("594f78c")]),
    null,
  );
});

test("a later release runs in full", () => {
  assert.equal(sprint2EngineSkipReason([release("0.0.29")]), null);
  assert.equal(sprint2EngineSkipReason([release("0.1.0")]), null);
  assert.equal(sprint2EngineSkipReason([release("1.0.0")]), null);
});

test("a mix of a local build and an old release still skips", () => {
  assert.ok(sprint2EngineSkipReason([local("594f78c"), release("0.0.28")]));
});

test("an unreadable version runs, so a real failure is never hidden", () => {
  assert.equal(sprint2EngineSkipReason([release("next")]), null);
  assert.equal(sprint2EngineSkipReason([]), null);
});

test("the helper reads the same packages and marker as pnpm engine:status", () => {
  assert.deepEqual([...ENGINE_PACKAGE_NAMES], [...ENGINE_PACKAGES]);
  assert.equal(LOCAL_ENGINE_MARKER_FILE, LOCAL_ENGINE_MARKER);
});
