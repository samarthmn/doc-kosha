import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// DK-82 round 7 (A): the local job ticker and the lifecycle-email timer must
// start from the server-start hook (src/instrumentation.ts), never while a
// page renders. A timer started inside a render keeps that render's cached GET
// reads for the life of the server, so a room-ZIP job reads its own first
// state again, saves over a newer version and retries for ever under
// `pnpm dev`. Playwright turns the ticker off, so no end-to-end test can catch
// this; this guards the start location instead. It reads source only, so it
// never skips. Run it with `pnpm test:unit`.

const read = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

const TIMER_STARTERS = [
  "startLocalJobTicker",
  "startLocalLifecycleEmailProcessor",
  "installJobExtensionBridge",
];

test("the root layout starts no local timer (DK-82 A: not from a render)", () => {
  const layout = read("src/app/layout.tsx");
  for (const starter of TIMER_STARTERS) {
    assert.ok(
      !layout.includes(starter),
      `src/app/layout.tsx must not call ${starter}: a timer started in a render captures that render's request cache`,
    );
  }
});

test("instrumentation starts both local timers at server start (DK-82 A)", () => {
  const instrumentation = read("src/instrumentation.ts");
  assert.match(
    instrumentation,
    /startLocalLifecycleEmailProcessor\s*\(/,
    "the lifecycle-email timer must start in instrumentation.register()",
  );
  assert.match(
    instrumentation,
    /startLocalJobTicker\s*\(/,
    "the local job ticker must start in instrumentation.register()",
  );
  // The job ticker is a local-only convenience, gated on the app environment.
  assert.match(
    instrumentation,
    /NEXT_PUBLIC_APP_ENV\s*===\s*"local"/,
    "the job ticker starts only when the app environment is local",
  );
});

test("the job ticker stays off under Playwright and off the local environment", () => {
  const ticker = read("src/server/jobs/localTicker.ts");
  assert.match(
    ticker,
    /PLAYWRIGHT.*===\s*"true"[\s\S]*return/,
    "ticker off under Playwright",
  );
  assert.match(
    ticker,
    /NEXT_PUBLIC_APP_ENV\s*!==\s*"local"[\s\S]*return/,
    "ticker off when not local",
  );
  // It installs the add-on job bridge before each tick (so add-on jobs are not
  // left unhandled); the bridge is passed in, not imported by src/server.
  assert.match(
    ticker,
    /installBridge/,
    "the ticker runs the add-on bridge before a tick",
  );
});
