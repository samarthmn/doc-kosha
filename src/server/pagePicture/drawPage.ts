import "server-only";

import { spawn } from "node:child_process";
import path from "node:path";

// Draws one page of a PDF, or a picture file, as a JPEG in a process of its own
// (draw-page.mjs).
//
// PDF.js can loop for ever or use gigabytes on a hostile file, and it blocks
// the thread it runs on. A separate process can be stopped, keeps the app
// answering, and starts with an empty environment, so that a hostile file
// never runs next to the app's keys.
//
// A route that calls this on a host that ships only traced files needs these
// in `outputFileTracingIncludes` (next.config.ts), because no import leads to
// them: src/server/pagePicture/*.mjs, pdfjs-dist (package.json,
// legacy/build, cmaps, standard_fonts, wasm) and @napi-rs/canvas with its
// package for the platform (@napi-rs/canvas-*).

export type DrawRefusal = "damaged" | "too_complex" | "unsupported";

export type DrawnPage =
  | { status: "ok"; jpeg: Uint8Array }
  | { status: "refused"; reason: DrawRefusal }
  /** The caller's own time ran out, also while waiting for a free place. */
  | { status: "timed_out" }
  /** The drawing process could not work at all; not the document's fault. */
  | { status: "failed" };

const MAX_PROCESSES = 2;

/** Most bytes of one picture: under 4.5 MB also as base64. */
const MAX_JPEG_BYTES = 3 * 1024 * 1024;

/** Read by draw-page.mjs. */
type DrawLimits = {
  source: "pdf" | "picture";
  /** Always 0 for a picture. */
  pageIndex: number;
  dotsPerInch: number;
  maxSidePixels: number;
  /**
   * Most pixels of a picture file, or of one picture in the page; the engine's
   * default limit.
   */
  maxImagePixels: number;
  maxOutputBytes: number;
  timeLimitMs: number;
  maxMemoryBytes: number;
};

const LIMITS: Omit<DrawLimits, "source" | "pageIndex"> = {
  dotsPerInch: 200,
  maxSidePixels: 3_400,
  maxImagePixels: 50_000_000,
  maxOutputBytes: MAX_JPEG_BYTES,
  timeLimitMs: 20_000,
  maxMemoryBytes: 1.5 * 1024 * 1024 * 1024,
};

const NODE_FLAGS = [
  // Part of the memory limit: makes Node clean up before it is reached.
  "--max-old-space-size=1024",
  "--disallow-code-generation-from-strings",
];

/** The exit codes of draw-page.mjs. */
const REFUSED_BY_EXIT_CODE: ReadonlyMap<number, DrawRefusal> = new Map([
  [10, "damaged"],
  [11, "too_complex"],
  [12, "unsupported"],
]);

// The app always runs from its root folder: `next dev`, `next start` and a
// traced build, which keeps the paths of its files.
const scriptPath = (): string =>
  path.join(process.cwd(), "src/server/pagePicture/draw-page.mjs");

// Kept on globalThis so that every server bundle counts the same processes.
type Places = { taken: number; waiting: (() => void)[] };
type GlobalWithPlaces = typeof globalThis & {
  __dockoshaPagePicturePlaces?: Places;
};
const places = (): Places =>
  ((globalThis as GlobalWithPlaces).__dockoshaPagePicturePlaces ??= {
    taken: 0,
    waiting: [],
  });

/** Waits for one of the places; false when the caller stopped waiting. */
const takePlace = async (signal: AbortSignal): Promise<boolean> => {
  const state = places();
  if (signal.aborted) return false;
  if (state.taken < MAX_PROCESSES) {
    state.taken += 1;
    return true;
  }
  return new Promise((resolve) => {
    const onFree = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    };
    const onAbort = () => {
      state.waiting = state.waiting.filter((entry) => entry !== onFree);
      resolve(false);
    };
    state.waiting.push(onFree);
    signal.addEventListener("abort", onAbort, { once: true });
  });
};

/** Hands the place to the next in line, or frees it. */
const leavePlace = (): void => {
  const state = places();
  const next = state.waiting.shift();
  if (next) next();
  else state.taken -= 1;
};

/** Runs the script once. Answers only after its process has ended. */
const runScript = (
  file: Uint8Array,
  what: Pick<DrawLimits, "source" | "pageIndex">,
  signal: AbortSignal,
): Promise<DrawnPage> =>
  new Promise((resolve) => {
    const limits: DrawLimits = { ...LIMITS, ...what };
    const child = spawn(
      process.execPath,
      [...NODE_FLAGS, scriptPath(), JSON.stringify(limits)],
      {
        // Empty on purpose; the type of Next asks for NODE_ENV.
        env: {} as NodeJS.ProcessEnv,
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );

    // Why this side stopped the process; the first reason counts.
    let stopped: DrawnPage | null = null;
    const stop = (answer: DrawnPage) => {
      stopped ??= answer;
      child.kill("SIGKILL");
    };
    const onAbort = () => stop({ status: "timed_out" });
    const timer = setTimeout(
      () => stop({ status: "refused", reason: "too_complex" }),
      LIMITS.timeLimitMs,
    );
    signal.addEventListener("abort", onAbort, { once: true });
    const finish = (answer: DrawnPage) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(answer);
    };

    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.byteLength;
      if (length > MAX_JPEG_BYTES) stop({ status: "failed" });
      else chunks.push(chunk);
    });

    child.on("error", (error) => {
      // Without a pid it never started, and "close" may not follow.
      if (child.pid !== undefined) return;
      console.error("[pagePicture] the drawing process did not start", {
        code: (error as NodeJS.ErrnoException).code,
      });
      finish({ status: "failed" });
    });
    child.on("close", (code, endSignal) => {
      if (stopped) return finish(stopped);
      if (code === null && endSignal !== "SIGKILL") {
        console.warn("[pagePicture] the drawing process was ended", {
          signal: endSignal,
        });
      }
      const reason =
        code === null
          ? // Killed at its own limits, or ended by the system or by Node
            // for lack of memory.
            "too_complex"
          : REFUSED_BY_EXIT_CODE.get(code);
      if (reason) return finish({ status: "refused", reason });
      if (code === 0 && length > 0) {
        return finish({
          status: "ok",
          jpeg: new Uint8Array(Buffer.concat(chunks)),
        });
      }
      console.error("[pagePicture] the drawing process failed", {
        code,
        signal: endSignal,
      });
      finish({ status: "failed" });
    });

    // The process may end before it has read everything.
    child.stdin.on("error", () => undefined);
    child.stdin.end(file);
  });

const drawInPlace = async (
  file: Uint8Array,
  what: Pick<DrawLimits, "source" | "pageIndex">,
  signal: AbortSignal,
): Promise<DrawnPage> => {
  if (!(await takePlace(signal))) return { status: "timed_out" };
  try {
    return await runScript(file, what, signal);
  } catch (error) {
    console.error("[pagePicture] the drawing process did not start", {
      code: (error as NodeJS.ErrnoException).code,
    });
    return { status: "failed" };
  } finally {
    leavePlace();
  }
};

/**
 * Draws a page (zero-based) on white, with its comments and form fields, at
 * 200 dpi and at most 3,400 pixels on the long side. At most two processes run
 * at once; `signal` ends the wait for a place and the drawing.
 */
export const drawPage = (
  pdf: Uint8Array,
  pageIndex: number,
  signal: AbortSignal,
): Promise<DrawnPage> => drawInPlace(pdf, { source: "pdf", pageIndex }, signal);

/**
 * Draws a PNG, JPEG or WebP file on white, turned as the camera held it and at
 * most 3,400 pixels on the long side. Shares the two places with `drawPage`.
 */
export const drawPicture = (
  file: Uint8Array,
  signal: AbortSignal,
): Promise<DrawnPage> =>
  drawInPlace(file, { source: "picture", pageIndex: 0 }, signal);
