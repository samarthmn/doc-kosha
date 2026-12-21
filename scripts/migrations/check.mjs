#!/usr/bin/env node
//
// Read-only smoke check for migration drift, in both streams.
//
//   pnpm migrations:check [--premium <dir>] [--db-url <url>] [--allow-remote]
//
// Options as for migrations:pending. Opens `begin transaction read only`,
// reads both history tables, rolls back, and reports:
//
//   pending        a file that is not applied
//   missing-file   a version that is applied but whose file is gone
//   changed        Core: the statements Supabase stored for a version differ
//                  from the file split the same way. Add-on: the file's
//                  sha256 differs from the checksum its runner recorded.
//   misordered     a file that is not applied while a newer version is
//   requires-core  an add-on migration whose `-- requires-core: <version>`
//                  line is missing, or names a Core version not applied
//   no-history     Core's history table does not exist
//
// Exits 1 on any finding, 0 when both streams are up to date. Never writes.

import console from "node:console";
import process from "node:process";

import {
  UsageError,
  connect,
  describeError,
  fail,
  inspect,
  parseArgs,
  resolveDbTarget,
} from "./lib.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2), {
    values: ["premium", "db-url"],
    flags: ["allow-remote"],
  });
  const target = resolveDbTarget(args);
  const client = await connect(target.url, target);
  try {
    const premiumDir =
      typeof args.premium === "string" ? args.premium : undefined;
    const { core, premium } = await inspect(client, { premiumDir });
    const findings = [...core.findings, ...(premium?.findings ?? [])];

    console.log(`Database: ${target.label}`);
    for (const finding of findings) {
      const where = finding.file ? `${finding.file}: ` : "";
      console.log(
        `${finding.stream.padEnd(8)} ${finding.kind.padEnd(14)} ${where}${finding.message}`,
      );
    }
    const summary = [
      `Core: ${core.files.length} files, ${core.applied.size} applied`,
      premium
        ? `Premium: ${premium.files.length} files, ${premium.applied.size} applied`
        : "Premium: not checked (pass --premium <dir>)",
    ].join(". ");
    if (findings.length === 0) {
      console.log(`No problems. Nothing pending. ${summary}.`);
    } else {
      console.log(`${findings.length} problem(s). ${summary}.`);
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  if (error instanceof UsageError) {
    fail(error.message);
    process.exitCode = 2;
  } else {
    fail(describeError(error));
  }
});
