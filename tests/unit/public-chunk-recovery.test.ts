import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// DK-53: when a /d or /r page chunk fails, the route's error boundary catches
// the ChunkLoadError, so it never reaches the inline watchdog's window
// listeners, and React has mounted, so the hydration deadline stands down.
// The error screen must ask the watchdog for its one automatic reload.

type FakeWindow = {
  location: { pathname: string; reload: () => void };
  sessionStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
  };
  addEventListener: () => void;
  setTimeout: () => number;
  __dkPublicHydrated?: boolean;
  __dkChunkReloadOnce?: (error: unknown) => boolean;
  __dkChunkReloadPending?: (error: unknown) => boolean;
};

const runWatchdog = async (
  pathname: string,
  // A reload keeps the tab's sessionStorage and the clock; pass them on.
  shared: { stored?: Map<string, string>; now?: { ms: number } } = {},
): Promise<{
  window: FakeWindow;
  reloads: () => number;
  now: { ms: number };
  stored: Map<string, string>;
}> => {
  const { publicChunkRecoveryScript } =
    await import("@/components/public/publicChunkRecoveryScript");
  let reloads = 0;
  const stored = shared.stored ?? new Map<string, string>();
  const now = shared.now ?? { ms: 1_000_000 };
  const window: FakeWindow = {
    location: {
      pathname,
      reload: () => {
        reloads += 1;
      },
    },
    sessionStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => {
        stored.set(key, value);
      },
    },
    addEventListener: () => {},
    setTimeout: () => 0,
  };
  const FakeDate = { now: () => now.ms };
  vm.runInNewContext(publicChunkRecoveryScript, {
    window,
    document: { readyState: "loading", body: null },
    Date: FakeDate,
    Number,
    String,
    Object,
    JSON,
  });
  return { window, reloads: () => reloads, now, stored };
};

const chunkError = () =>
  Object.assign(new Error("Loading chunk 9112 failed."), {
    name: "ChunkLoadError",
  });

test("after hydration, a caught chunk error reloads once per window", async () => {
  const { window, reloads, now } = await runWatchdog("/d/doc/link");
  window.__dkPublicHydrated = true;
  assert.equal(typeof window.__dkChunkReloadOnce, "function");

  assert.equal(window.__dkChunkReloadOnce?.(chunkError()), true);
  assert.equal(reloads(), 1);

  // The reloaded page fails again: no second reload, the error screen stays.
  now.ms += 5_000;
  assert.equal(window.__dkChunkReloadOnce?.(chunkError()), false);
  assert.equal(reloads(), 1);

  // Past the 30 s window it may reload again.
  now.ms += 30_001;
  assert.equal(window.__dkChunkReloadOnce?.(chunkError()), true);
  assert.equal(reloads(), 2);
});

test("other errors and other routes never reload", async () => {
  const { window, reloads } = await runWatchdog("/r/room/link");
  assert.equal(window.__dkChunkReloadOnce?.(new Error("boom")), false);
  assert.equal(window.__dkChunkReloadOnce?.(undefined), false);
  assert.equal(reloads(), 0);

  const owner = await runWatchdog("/documents/view/abc");
  assert.equal(owner.window.__dkChunkReloadOnce, undefined);
});

test("the /d and /r error screen asks the watchdog to reload", async () => {
  const { requestChunkRecoveryReload } =
    await import("@/components/public/chunkRecoveryReload");
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  const seen: unknown[] = [];
  try {
    delete globals.window;
    assert.equal(requestChunkRecoveryReload(chunkError()), false);
    globals.window = {};
    assert.equal(requestChunkRecoveryReload(chunkError()), false);
    globals.window = {
      __dkChunkReloadOnce: (error: unknown) => {
        seen.push(error);
        return true;
      },
    };
    const error = chunkError();
    assert.equal(requestChunkRecoveryReload(error), true);
    assert.deepEqual(seen, [error]);
  } finally {
    if (previous === undefined) delete globals.window;
    else globals.window = previous;
  }

  const screen = await readFile(
    "src/components/public/PublicRouteErrorScreen.tsx",
    "utf8",
  );
  assert.match(screen, /requestChunkRecoveryReload\(error\)/);
  for (const route of ["src/app/d/error.tsx", "src/app/r/error.tsx"]) {
    assert.match(await readFile(route, "utf8"), /<PublicRouteErrorScreen /);
  }
});

// DK-55: the error screen must not flash "Reload page" while the automatic
// reload is about to run. It asks first, without using the reload.

test("the watchdog says whether a reload is still due, without using it", async () => {
  const { window, reloads, now } = await runWatchdog("/d/doc/link");
  assert.equal(typeof window.__dkChunkReloadPending, "function");
  assert.equal(window.__dkChunkReloadPending?.(new Error("boom")), false);
  assert.equal(window.__dkChunkReloadPending?.(chunkError()), true);
  assert.equal(window.__dkChunkReloadPending?.(chunkError()), true);
  assert.equal(reloads(), 0, "asking never reloads");

  assert.equal(window.__dkChunkReloadOnce?.(chunkError()), true);
  now.ms += 5_000;
  assert.equal(window.__dkChunkReloadPending?.(chunkError()), false);
  now.ms += 30_001;
  assert.equal(window.__dkChunkReloadPending?.(chunkError()), true);
});

test("the error screen shows Reload page only when no automatic reload is due", async () => {
  const { PublicRouteErrorScreen } =
    await import("@/components/public/PublicRouteErrorScreen");
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  const render = (pending: boolean | undefined, error: Error): string => {
    globals.window =
      pending === undefined
        ? {}
        : {
            __dkChunkReloadPending: () => pending,
            __dkChunkReloadOnce: () => pending,
          };
    return renderToStaticMarkup(
      React.createElement(PublicRouteErrorScreen, { error }),
    );
  };
  try {
    assert.doesNotMatch(render(true, chunkError()), /Reload page/);
    assert.match(render(false, chunkError()), /Reload page/);
    assert.match(render(undefined, chunkError()), /Reload page/);
    assert.match(render(undefined, new Error("boom")), /Reload page/);
  } finally {
    if (previous === undefined) delete globals.window;
    else globals.window = previous;
  }
});

test("after navigating inside a room, a caught chunk error still reloads only once (DK-59)", async () => {
  // The page first loads at the room, then the viewer opens a file in it.
  const room = await runWatchdog("/r/room/link");
  room.window.__dkPublicHydrated = true;
  room.window.location.pathname = "/r/room/link/file/abc";

  // The file's chunk fails: the one automatic reload.
  assert.equal(room.window.__dkChunkReloadOnce?.(chunkError()), true);
  assert.equal(room.reloads(), 1);

  // The reload loads the file's path in the same tab, and the chunk fails
  // again: no second reload, and the error screen's prompt may show.
  room.now.ms += 250;
  const file = await runWatchdog("/r/room/link/file/abc", room);
  file.window.__dkPublicHydrated = true;
  assert.equal(file.window.__dkChunkReloadPending?.(chunkError()), false);
  assert.equal(file.window.__dkChunkReloadOnce?.(chunkError()), false);
  assert.equal(file.reloads(), 0);
  assert.deepEqual(
    [...room.stored.keys()],
    ["dk-chunk-recovery:/r/room/link/file/abc"],
  );
});
