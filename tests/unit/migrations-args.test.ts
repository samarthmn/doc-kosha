import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  UsageError,
  parseArgs,
  resolveDbTarget,
} from "../../scripts/migrations/lib.mjs";

// Sprint 3 (DK-70), task 3, fix B4 in Core's copy of the parser: a flag
// given a value means what the value says, so "--allow-remote=false" never
// lets pnpm migrations:pending or migrations:check reach another machine.
// Design D1: Core's privilege test leaves out functions marked
// "dockosha-addon:", so no Core migration may use that marker.

const SPEC = { values: ["premium", "db-url"], flags: ["allow-remote"] };
// A name that never resolves (RFC 6761), so nothing is ever reached.
const REMOTE = "postgresql://postgres@db.example.invalid:5432/postgres";

test("a bare flag is on; =true and =1 are on; =false and =0 are off", () => {
  assert.equal(parseArgs(["--allow-remote"], SPEC)["allow-remote"], true);
  assert.equal(parseArgs(["--allow-remote=true"], SPEC)["allow-remote"], true);
  assert.equal(parseArgs(["--allow-remote=1"], SPEC)["allow-remote"], true);
  assert.equal(
    parseArgs(["--allow-remote=false"], SPEC)["allow-remote"],
    false,
  );
  assert.equal(parseArgs(["--allow-remote=0"], SPEC)["allow-remote"], false);
});

test("any other flag value is a usage error, not a silent yes", () => {
  for (const value of ["no", "off", "yes", "", "False"]) {
    assert.throws(
      () => parseArgs([`--allow-remote=${value}`], SPEC),
      (error: unknown) =>
        error instanceof UsageError &&
        /--allow-remote takes no value/.test(String(error)),
      `--allow-remote=${value}`,
    );
  }
});

test("--allow-remote=false refuses a database on another machine", () => {
  for (const argv of [
    ["--db-url", REMOTE],
    ["--db-url", REMOTE, "--allow-remote=false"],
    ["--db-url", REMOTE, "--allow-remote=0"],
  ]) {
    assert.throws(
      () => resolveDbTarget(parseArgs(argv, SPEC)),
      (error: unknown) =>
        error instanceof UsageError &&
        /Refusing to connect to db\.example\.invalid/.test(String(error)),
      argv.join(" "),
    );
  }
  assert.equal(
    resolveDbTarget(parseArgs(["--db-url", REMOTE, "--allow-remote"], SPEC))
      .local,
    false,
  );
});

test("both commands refuse --allow-remote=false before connecting", () => {
  for (const script of ["pending.mjs", "check.mjs"]) {
    const run = spawnSync(
      process.execPath,
      [
        path.join("scripts", "migrations", script),
        "--db-url",
        REMOTE,
        "--allow-remote=false",
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(run.status, 2, `${script}: ${run.stdout}${run.stderr}`);
    assert.match(
      run.stderr,
      /Refusing to connect to db\.example\.invalid/,
      script,
    );
  }
});

test("no Core migration uses the add-on marker", () => {
  const dir = path.join(process.cwd(), "supabase", "migrations");
  const marked = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .filter((file) =>
      readFileSync(path.join(dir, file), "utf8").includes("dockosha-addon:"),
    );
  assert.deepEqual(marked, []);
});
