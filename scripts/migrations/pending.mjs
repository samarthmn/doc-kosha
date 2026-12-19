#!/usr/bin/env node
//
// Lists the migrations a database still needs, in release order: Core
// first, then the optional add-on's stream.
//
//   pnpm migrations:pending [--premium <dir>] [--db-url <url>] [--allow-remote]
//
//   --premium <dir>   an add-on checkout; its supabase/migrations/ is listed
//                     after Core, compared with the add-on runner's history
//   --db-url <url>    default: the local Supabase database on the port in
//                     supabase/config.toml
//   --allow-remote    allow a database that is not on this machine. Agents
//                     and tests never pass it.
//
// Reads only (one read-only transaction). Core is compared with Supabase's
// history table; apply Core with the Supabase CLI and the add-on stream with
// the add-on's own `pnpm migrate`. Exits 0 when the list could be read,
// whether or not anything is pending. Drift is reported by migrations:check.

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

    console.log(`Database: ${target.label}`);
    let count = 0;
    for (const file of core.pending) {
      count += 1;
      console.log(`${String(count).padStart(3)}. core     ${file.file}`);
    }
    for (const file of premium?.pending ?? []) {
      count += 1;
      const needs = file.requiresCore
        ? ` (requires core ${file.requiresCore})`
        : "";
      console.log(
        `${String(count).padStart(3)}. premium  ${file.file}${needs}`,
      );
    }
    if (count === 0) console.log("Nothing pending.");
    console.log(
      `Core: ${core.applied.size} applied, ${core.pending.length} pending.`,
    );
    if (premium) {
      console.log(
        `Premium: ${premium.applied.size} applied, ${premium.pending.length} pending.`,
      );
    } else {
      console.log("Premium: not listed (pass --premium <dir>).");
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
