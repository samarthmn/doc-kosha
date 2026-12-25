import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { inspect } from "../../scripts/migrations/lib.mjs";

// Sprint 3 (DK-70), task 3: pnpm migrations:check finds a deleted, edited
// or misordered migration in either stream, and an add-on migration whose
// Core migration is missing. The database is faked: each history table
// returns the rows a test gives it, and every query must run inside one
// read-only transaction.

const CORE_VERSIONS = readdirSync(
  path.join(process.cwd(), "supabase", "migrations"),
)
  .map((file) => /^(\d+)_(.*)\.sql$/.exec(file))
  .filter((match): match is RegExpExecArray => match !== null)
  .map((match) => ({ version: match[1], name: match[2] }))
  .sort((a, b) => a.version.localeCompare(b.version));

type Row = Record<string, string | null>;

const fakeClient = (args: { core: Row[]; premium?: Row[] | null }) => {
  const queries: string[] = [];
  const query = async (sql: string): Promise<Row[]> => {
    queries.push(sql);
    if (sql.startsWith("select to_regclass('supabase_migrations")) {
      return [{ ok: "t" }];
    }
    if (sql.startsWith("select to_regclass('premium_migrations")) {
      return [{ ok: args.premium === null ? "f" : "t" }];
    }
    if (sql.includes("array_to_json(statements)")) return args.core;
    if (sql.includes("checksum")) return args.premium ?? [];
    return [];
  };
  return { client: { query }, queries };
};

/** Every Core file applied, with no stored statements (not compared). */
const coreApplied = (): Row[] =>
  CORE_VERSIONS.map(({ version, name }) => ({
    version,
    name,
    statements: null,
  }));

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

const makePremium = (t: TestContext, files: Record<string, string>) => {
  const parent = path.join(process.cwd(), "tmp");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(path.join(parent, "migrations-check-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "supabase", "migrations");
  mkdirSync(dir, { recursive: true });
  for (const [file, sql] of Object.entries(files)) {
    writeFileSync(path.join(dir, file), sql);
  }
  return root;
};

const kinds = (findings: { kind: string; version?: string }[]) =>
  findings.map((finding) => `${finding.kind}:${finding.version ?? ""}`).sort();

test("everything applied and unchanged: no findings, and the checks only read", async () => {
  const { client, queries } = fakeClient({ core: coreApplied() });
  const { core, premium } = await inspect(client, {});
  assert.deepEqual(core.findings, []);
  assert.equal(premium, null);
  assert.equal(queries[0], "begin transaction read only");
  assert.equal(queries.at(-1), "rollback");
});

test("Core: a deleted file, an edited file and a skipped older file are each found", async () => {
  assert.ok(CORE_VERSIONS.length >= 3);
  const rows = coreApplied();
  const skipped = rows.splice(1, 1)[0];
  rows[0] = { ...rows[0], statements: JSON.stringify(["select 'edited'"]) };
  rows.push({ version: "29990101000000", name: "gone", statements: null });
  const { client } = fakeClient({ core: rows });
  const { core } = await inspect(client, {});
  assert.deepEqual(
    kinds(core.findings),
    [
      `changed:${rows[0].version}`,
      "missing-file:29990101000000",
      `misordered:${skipped.version}`,
      `pending:${skipped.version}`,
    ].sort(),
  );
});

test("Core: a missing history table is reported", async () => {
  const { client } = fakeClient({ core: [] });
  const query = client.query;
  const { core } = await inspect(
    {
      query: async (sql: string) =>
        sql.startsWith("select to_regclass('supabase_migrations")
          ? [{ ok: "f" }]
          : query(sql),
    },
    {},
  );
  assert.equal(core.findings[0].kind, "no-history");
});

test("add-on: pending, edited, deleted, misordered and requires-core problems", async (t) => {
  const latestCore = CORE_VERSIONS.at(-1)!.version;
  const first = `-- requires-core: ${latestCore}\nselect 1;\n`;
  const second = `-- requires-core: ${latestCore}\nselect 2;\n`;
  const noLine = "select 3;\n";
  const unknownCore = "-- requires-core: 19990101000000\nselect 4;\n";
  const root = makePremium(t, {
    "30000101000001_first.sql": first,
    "30000101000002_second.sql": second,
    "30000101000003_no_line.sql": noLine,
    "30000101000004_unknown_core.sql": unknownCore,
  });
  const { client } = fakeClient({
    core: coreApplied(),
    premium: [
      // Applied, then edited on disk.
      { version: "30000101000001", name: "first", checksum: sha256("old") },
      // 2 is skipped while 5 (newer, file deleted) is applied.
      { version: "30000101000005", name: "gone", checksum: sha256("x") },
    ],
  });
  const { core, premium } = await inspect(client, { premiumDir: root });
  assert.deepEqual(core.findings, []);
  assert.ok(premium);
  assert.deepEqual(
    kinds(premium.findings),
    [
      "changed:30000101000001",
      "pending:30000101000002",
      "misordered:30000101000002",
      "pending:30000101000003",
      "misordered:30000101000003",
      "pending:30000101000004",
      "misordered:30000101000004",
      "missing-file:30000101000005",
      "requires-core:30000101000003",
      "requires-core:30000101000004",
    ].sort(),
  );
  const unknown = premium.findings.find(
    (finding) =>
      finding.kind === "requires-core" && finding.version === "30000101000004",
  );
  assert.match(String(unknown?.message), /has no file in this checkout/);
});

test("add-on: a matching checksum is clean, and a Core migration not yet applied is named", async (t) => {
  const latestCore = CORE_VERSIONS.at(-1)!.version;
  const sql = `-- requires-core: ${latestCore}\nselect 1;\n`;
  const root = makePremium(t, { "30000101000001_first.sql": sql });
  const clean = fakeClient({
    core: coreApplied(),
    premium: [
      { version: "30000101000001", name: "first", checksum: sha256(sql) },
    ],
  });
  assert.deepEqual(
    (await inspect(clean.client, { premiumDir: root })).premium?.findings,
    [],
  );

  const withoutLatest = coreApplied().slice(0, -1);
  const behind = fakeClient({ core: withoutLatest, premium: [] });
  const result = await inspect(behind.client, { premiumDir: root });
  const requires = result.premium?.findings.find(
    (finding) => finding.kind === "requires-core",
  );
  assert.match(
    String(requires?.message),
    new RegExp(`${latestCore}, which is not applied`),
  );
});
