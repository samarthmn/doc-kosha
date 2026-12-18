import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import ImageViewer from "@/components/documents/renderers/ImageViewer";
import {
  ON_SCREEN_WATERMARK_MAX_STAMPS,
  OnScreenWatermark,
  OnScreenWatermarkFailure,
  judgeOnScreenWatermark,
  layoutOnScreenWatermark,
  type OnScreenWatermarkMeasurement,
} from "@/components/documents/watermark/OnScreenWatermark";
import {
  WATERMARK_GATE_TIMEOUT_MS,
  WATERMARK_ROUTE_PATH,
  initialWatermarkGate,
  startWatermarkGate,
  watermarkGateKey,
  watermarkGateReducer,
  type WatermarkGateAction,
  type WatermarkGateInput,
  type WatermarkGateModel,
  type WatermarkGateRuntime,
} from "@/components/documents/watermark/useWatermarkGate";
import {
  guardOnScreenWatermarkVideo,
  isBareVideoFullscreen,
  onScreenWatermarkPlayerOptions,
  supportsElementFullscreen,
} from "@/components/documents/watermark/videoWatermarkRules";
import { PublicMessagesProvider } from "@/modules/public-links/PublicMessagesContext";
import { getPublicMessages } from "@/modules/public-links/i18n";
import { PUBLIC_LANGUAGE_VALUES } from "@/modules/public-links/types";

const LINK_ID = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_ID = "22222222-2222-4222-8222-222222222222";
const ROOM_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_DOCUMENT_ID = "44444444-4444-4444-8444-444444444444";
const LINES = [
  "Acme confidential",
  "viewer@example.com",
  "203.0.113.7",
  "2026-12-13T09:30:00.000Z",
];

const target: WatermarkGateInput = {
  required: true,
  linkId: LINK_ID,
  documentId: DOCUMENT_ID,
  dataRoomId: null,
};

type PendingRequest = {
  url: string;
  init: RequestInit;
  respond: (status: number, body: unknown) => void;
  respondWithText: (status: number, text: string) => void;
  fail: (error: unknown) => void;
};

const createGate = (input: WatermarkGateInput) => {
  let model: WatermarkGateModel = initialWatermarkGate(input);
  const actions: WatermarkGateAction[] = [];
  const dispatch = (action: WatermarkGateAction) => {
    actions.push(action);
    model = watermarkGateReducer(model, action);
  };
  const requests: PendingRequest[] = [];
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  let nextTimer = 1;
  const runtime: WatermarkGateRuntime = {
    fetch: (url, init) =>
      new Promise<Response>((resolve, reject) => {
        requests.push({
          url,
          init,
          respond: (status, body) =>
            resolve(
              new Response(JSON.stringify(body), {
                status,
                headers: { "Content-Type": "application/json" },
              }),
            ),
          respondWithText: (status, text) =>
            resolve(new Response(text, { status })),
          fail: (error) => reject(error),
        });
      }),
    setTimeout: (callback, delayMs) => {
      const id = nextTimer++;
      timers.set(id, { callback, delayMs });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  const stop = startWatermarkGate(input, dispatch, runtime);
  return {
    get model() {
      return model;
    },
    actions,
    requests,
    timers,
    stop,
    dispatch,
    /** Runs every pending timer, as if 5 seconds passed. */
    elapse: () => {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        timer.callback();
      }
    },
  };
};

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

test("a link without a watermark shows the file without asking for a mark", () => {
  const gate = createGate({ ...target, required: false });
  assert.equal(gate.model.state, "not_required");
  assert.deepEqual(gate.model.lines, []);
  assert.equal(gate.requests.length, 0);
  assert.equal(gate.timers.size, 0);
  gate.stop();
  assert.equal(gate.actions.length, 0);
});

test("a watermark link asks the watermark route once, with a 5-second limit", () => {
  const gate = createGate({ ...target, dataRoomId: ROOM_ID });
  assert.equal(gate.model.state, "loading");
  assert.equal(gate.requests.length, 1);
  const [request] = gate.requests;
  assert.equal(WATERMARK_ROUTE_PATH, "/api/public/links/watermark");
  assert.equal(request.url, WATERMARK_ROUTE_PATH);
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(request.init.body)), {
    linkId: LINK_ID,
    documentId: DOCUMENT_ID,
    dataRoomId: ROOM_ID,
  });
  assert.equal(WATERMARK_GATE_TIMEOUT_MS, 5_000);
  assert.deepEqual(
    [...gate.timers.values()].map((timer) => timer.delayMs),
    [5_000],
  );
  gate.stop();
});

test("a document link sends no room id", () => {
  const gate = createGate(target);
  assert.deepEqual(JSON.parse(String(gate.requests[0].init.body)), {
    linkId: LINK_ID,
    documentId: DOCUMENT_ID,
  });
  gate.stop();
});

test("a route error fails closed", async () => {
  for (const status of [400, 401, 403, 404, 410, 500, 503]) {
    const gate = createGate(target);
    gate.requests[0].respond(status, { error: "Access expired" });
    await settle();
    assert.equal(gate.model.state, "failed", String(status));
    assert.deepEqual(gate.model.lines, []);
    gate.stop();
  }
});

test("a network error fails closed", async () => {
  const gate = createGate(target);
  gate.requests[0].fail(new TypeError("Failed to fetch"));
  await settle();
  assert.equal(gate.model.state, "failed");
  gate.stop();
});

test("an answer that is not JSON fails closed", async () => {
  const gate = createGate(target);
  gate.requests[0].respondWithText(200, "<!doctype html><p>Sign in</p>");
  await settle();
  assert.equal(gate.model.state, "failed");
  gate.stop();
});

test("no answer within 5 seconds fails closed, and a late answer changes nothing", async () => {
  const gate = createGate(target);
  gate.elapse();
  assert.equal(gate.model.state, "failed");

  gate.requests[0].respond(200, { apply: true, lines: LINES });
  await settle();
  assert.equal(gate.model.state, "failed");
  assert.deepEqual(gate.model.lines, []);

  gate.dispatch({ type: "drawn", key: gate.model.key, ok: true });
  assert.equal(gate.model.state, "failed");
  gate.stop();
});

test("apply: false fails closed", async () => {
  const gate = createGate(target);
  gate.requests[0].respond(200, { apply: false });
  await settle();
  assert.equal(gate.model.state, "failed");
  gate.stop();
});

test("an answer without usable lines fails closed", async () => {
  for (const body of [
    { apply: true },
    { apply: true, lines: [] },
    { apply: true, lines: ["   ", ""] },
    { apply: true, lines: "viewer@example.com" },
    { apply: true, lines: ["viewer@example.com", 7] },
    { apply: "true", lines: LINES },
    null,
    [],
    "apply",
  ]) {
    const gate = createGate(target);
    gate.requests[0].respond(200, body);
    await settle();
    assert.equal(gate.model.state, "failed", JSON.stringify(body));
    assert.deepEqual(gate.model.lines, []);
    gate.stop();
  }
});

test("with lines the file waits for the overlay, and shows once it has drawn", async () => {
  const gate = createGate(target);
  gate.requests[0].respond(200, {
    apply: true,
    lines: LINES,
    definition: { text: "Acme confidential" },
    dynamic: null,
    image_signed_url: null,
  });
  await settle();
  assert.equal(gate.model.state, "loading");
  assert.deepEqual(gate.model.lines, LINES);

  gate.dispatch({ type: "drawn", key: gate.model.key, ok: true });
  assert.equal(gate.model.state, "ready");
  assert.deepEqual(gate.model.lines, LINES);

  // The limit only guards the wait: a mark on screen stays on screen.
  gate.elapse();
  assert.equal(gate.model.state, "ready");
  gate.stop();
});

test("an overlay that cannot draw fails closed", async () => {
  const gate = createGate(target);
  gate.requests[0].respond(200, { apply: true, lines: LINES });
  await settle();
  gate.dispatch({ type: "drawn", key: gate.model.key, ok: false });
  assert.equal(gate.model.state, "failed");
  assert.deepEqual(gate.model.lines, []);
  gate.stop();
});

test("a mark that stops drawing after the file showed hides the file", async () => {
  const gate = createGate(target);
  gate.requests[0].respond(200, { apply: true, lines: LINES });
  await settle();
  gate.dispatch({ type: "drawn", key: gate.model.key, ok: true });
  assert.equal(gate.model.state, "ready");
  gate.dispatch({ type: "drawn", key: gate.model.key, ok: false });
  assert.equal(gate.model.state, "failed");
  gate.stop();
});

test("an overlay that never draws (zero size) fails at the 5-second limit", async () => {
  const gate = createGate(target);
  gate.requests[0].respond(200, { apply: true, lines: LINES });
  await settle();
  assert.equal(gate.model.state, "loading");
  gate.elapse();
  assert.equal(gate.model.state, "failed");
  gate.stop();
});

test("drawn before any answer does not show the file", () => {
  const gate = createGate(target);
  gate.dispatch({ type: "drawn", key: gate.model.key, ok: true });
  assert.equal(gate.model.state, "loading");
  gate.stop();
});

test("lines are trimmed and capped like the burned-in payload", async () => {
  const gate = createGate(target);
  const long = "x".repeat(3_000);
  gate.requests[0].respond(200, {
    apply: true,
    lines: [
      "  Acme  ",
      "",
      long,
      ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
    ],
  });
  await settle();
  assert.equal(gate.model.state, "loading");
  assert.equal(gate.model.lines.length, 16);
  assert.equal(gate.model.lines[0], "Acme");
  assert.equal(gate.model.lines[1].length, 2_048);
  gate.stop();
});

test("stopping the gate cancels the request, the timer and every later update", async () => {
  const gate = createGate(target);
  const signal = gate.requests[0].init.signal;
  gate.stop();
  assert.equal(signal?.aborted, true);
  assert.equal(gate.timers.size, 0);
  gate.requests[0].respond(200, { apply: true, lines: LINES });
  await settle();
  assert.equal(gate.actions.length, 0);
  assert.equal(gate.model.state, "loading");
});

test("updates for another file or link are ignored", () => {
  const otherKey = watermarkGateKey({
    ...target,
    documentId: OTHER_DOCUMENT_ID,
  });
  let model = initialWatermarkGate(target);
  assert.notEqual(model.key, otherKey);
  model = watermarkGateReducer(model, {
    type: "answer",
    key: otherKey,
    body: { apply: true, lines: LINES },
  });
  assert.equal(model.state, "loading");
  assert.deepEqual(model.lines, []);
  model = watermarkGateReducer(model, { type: "route_error", key: otherKey });
  model = watermarkGateReducer(model, { type: "timeout", key: otherKey });
  assert.equal(model.state, "loading");
});

test("a new file starts a new wait; the same file keeps its state", () => {
  let model = initialWatermarkGate(target);
  model = watermarkGateReducer(model, { type: "route_error", key: model.key });
  assert.equal(model.state, "failed");

  assert.equal(
    watermarkGateReducer(model, { type: "reset", input: target }),
    model,
  );
  const next = watermarkGateReducer(model, {
    type: "reset",
    input: { ...target, documentId: OTHER_DOCUMENT_ID },
  });
  assert.equal(next.state, "loading");
  assert.deepEqual(next.lines, []);
  const unmarked = watermarkGateReducer(model, {
    type: "reset",
    input: { ...target, required: false },
  });
  assert.equal(unmarked.state, "not_required");
});

test("failed and not_required are final", () => {
  for (const start of [
    watermarkGateReducer(initialWatermarkGate(target), {
      type: "timeout",
      key: watermarkGateKey(target),
    }),
    initialWatermarkGate({ ...target, required: false }),
  ]) {
    let model = start;
    for (const action of [
      { type: "answer", key: model.key, body: { apply: true, lines: LINES } },
      { type: "drawn", key: model.key, ok: true },
      { type: "drawn", key: model.key, ok: false },
      { type: "timeout", key: model.key },
      { type: "route_error", key: model.key },
    ] satisfies WatermarkGateAction[]) {
      model = watermarkGateReducer(model, action);
    }
    assert.equal(model.state, start.state);
  }
});

const measurement = (
  overrides: Partial<OnScreenWatermarkMeasurement> = {},
): OnScreenWatermarkMeasurement => ({
  width: 640,
  height: 360,
  containerWidth: 640,
  containerHeight: 360,
  visibility: "visible",
  opacity: 1,
  stampCount: 12,
  ...overrides,
});

test("the overlay counts as drawn only when it is laid out, visible and stamped", () => {
  assert.equal(judgeOnScreenWatermark(measurement()), "drawn");
  // Nothing is laid out yet (or the whole viewer is hidden): wait; the
  // gate's 5-second limit decides.
  assert.equal(
    judgeOnScreenWatermark(
      measurement({
        width: 0,
        height: 0,
        containerWidth: 0,
        containerHeight: 0,
      }),
    ),
    "waiting",
  );
  // A zero-size overlay over a file that has room on screen.
  assert.equal(
    judgeOnScreenWatermark(measurement({ width: 0, height: 0 })),
    "not_drawn",
  );
  assert.equal(judgeOnScreenWatermark(measurement({ height: 0 })), "not_drawn");
  for (const visibility of ["hidden", "collapse"]) {
    assert.equal(
      judgeOnScreenWatermark(measurement({ visibility })),
      "not_drawn",
    );
  }
  assert.equal(
    judgeOnScreenWatermark(measurement({ opacity: 0 })),
    "not_drawn",
  );
  assert.equal(
    judgeOnScreenWatermark(measurement({ opacity: Number.NaN })),
    "not_drawn",
  );
  assert.equal(
    judgeOnScreenWatermark(measurement({ stampCount: 0 })),
    "not_drawn",
  );
});

test("a zero-size box or no lines gives no layout", () => {
  for (const [width, height] of [
    [0, 300],
    [300, 0],
    [0, 0],
    [-5, 300],
    [Number.NaN, 300],
    [Number.POSITIVE_INFINITY, 300],
  ]) {
    assert.equal(
      layoutOnScreenWatermark({ width, height, lines: LINES }),
      null,
    );
  }
  assert.equal(
    layoutOnScreenWatermark({ width: 300, height: 200, lines: [] }),
    null,
  );
  assert.equal(
    layoutOnScreenWatermark({ width: 300, height: 200, lines: ["  "] }),
    null,
  );
});

test("the stamps cover the whole box at every size, phones included", () => {
  for (const [width, height] of [
    [328, 185],
    [360, 640],
    [1280, 720],
    [1920, 1080],
    [3840, 2160],
    [120, 1600],
    [40, 40],
  ]) {
    const label = `${width}x${height}`;
    const layout = layoutOnScreenWatermark({ width, height, lines: LINES });
    assert.ok(layout, label);
    assert.deepEqual(layout.lines, LINES, label);
    assert.ok(layout.stamps.length >= 1, label);
    assert.ok(layout.stamps.length <= ON_SCREEN_WATERMARK_MAX_STAMPS, label);
    assert.ok(layout.fontSizePx >= 11 && layout.fontSizePx <= 24, label);

    // The rotated square is centred on the box and reaches past its corners.
    assert.ok(layout.squareSize >= Math.hypot(width, height), label);
    const centreX = layout.offsetX + layout.squareSize / 2;
    const centreY = layout.offsetY + layout.squareSize / 2;
    assert.ok(Math.abs(centreX - width / 2) <= 1, label);
    assert.ok(Math.abs(centreY - height / 2) <= 1, label);

    // Every point of the box is close to a stamp.
    const angle = (-layout.rotationDeg * Math.PI) / 180;
    const reach = Math.hypot(layout.stepX, layout.stepY) / 2 + 1;
    for (let column = 0; column <= 8; column += 1) {
      for (let row = 0; row <= 8; row += 1) {
        const dx = (width * column) / 8 - centreX;
        const dy = (height * row) / 8 - centreY;
        const x =
          layout.squareSize / 2 + dx * Math.cos(angle) - dy * Math.sin(angle);
        const y =
          layout.squareSize / 2 + dx * Math.sin(angle) + dy * Math.cos(angle);
        assert.ok(x >= 0 && x <= layout.squareSize, label);
        assert.ok(y >= 0 && y <= layout.squareSize, label);
        const nearest = Math.min(
          ...layout.stamps.map((stamp) => Math.hypot(stamp.x - x, stamp.y - y)),
        );
        assert.ok(nearest <= reach, `${label} at ${column},${row}`);
      }
    }
  }
});

const decodeHtml = (html: string): string =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

test("the overlay is hidden from screen readers and lets every click through", () => {
  const html = renderToStaticMarkup(
    React.createElement(OnScreenWatermark, {
      lines: LINES,
      onDrawn: () => undefined,
    }),
  );
  assert.match(html, /aria-hidden="true"/);
  assert.match(html, /data-dk-on-screen-watermark=""/);
  assert.match(html, /pointer-events-none/);
  assert.match(html, /select-none/);
  assert.match(html, /absolute inset-0/);
});

test("V3 is announced in every viewer language", () => {
  for (const language of PUBLIC_LANGUAGE_VALUES) {
    const html = decodeHtml(
      renderToStaticMarkup(
        React.createElement(PublicMessagesProvider, {
          language,
          children: React.createElement(OnScreenWatermarkFailure),
        }),
      ),
    );
    assert.match(html, /role="alert"/, language);
    assert.ok(
      html.includes(getPublicMessages(language).messages.watermarkFailed),
      language,
    );
  }
});

test("on a watermark link the image has no source until the mark is drawn", () => {
  const src = "/api/public/links/file?linkId=a&documentId=b&variant=original";
  const marked = renderToStaticMarkup(
    React.createElement(ImageViewer, {
      src,
      scale: 1,
      watermark: { linkId: LINK_ID, documentId: DOCUMENT_ID, dataRoomId: null },
    }),
  );
  assert.doesNotMatch(marked, /<img/);
  assert.doesNotMatch(marked, /links\/file/);

  const unmarked = renderToStaticMarkup(
    React.createElement(ImageViewer, { src, scale: 1 }),
  );
  assert.match(unmarked, /<img[^>]*src="\/api\/public\/links\/file\?/);
});

test("watermark links turn picture-in-picture off and keep fullscreen only where the mark follows", () => {
  assert.deepEqual(
    onScreenWatermarkPlayerOptions({ elementFullscreen: true }),
    {
      disablePictureInPicture: true,
      enableDocumentPictureInPicture: false,
      controlBar: { pictureInPictureToggle: false, fullscreenToggle: true },
      userActions: { doubleClick: true },
    },
  );
  // Where only the device's own player can go fullscreen (iPhone), the mark
  // cannot follow: no fullscreen button and no double-click fullscreen.
  assert.deepEqual(
    onScreenWatermarkPlayerOptions({ elementFullscreen: false }),
    {
      disablePictureInPicture: true,
      enableDocumentPictureInPicture: false,
      controlBar: { pictureInPictureToggle: false, fullscreenToggle: false },
      userActions: { doubleClick: false },
    },
  );
});

test("element fullscreen counts only where the page can make the player itself fullscreen", () => {
  assert.equal(supportsElementFullscreen({ fullscreenEnabled: true }), true);
  assert.equal(
    supportsElementFullscreen({ webkitFullscreenEnabled: true }),
    true,
  );
  assert.equal(supportsElementFullscreen({ fullscreenEnabled: false }), false);
  assert.equal(supportsElementFullscreen({}), false);
});

type FakeDocument = EventTarget & {
  fullscreenElement: unknown;
  webkitFullscreenElement?: unknown;
  pictureInPictureElement: unknown;
  exitFullscreen: () => Promise<void>;
  exitPictureInPicture: () => Promise<void>;
};

type FakeVideo = EventTarget & {
  pause: () => void;
  webkitPresentationMode?: string;
  webkitDisplayingFullscreen?: boolean;
  webkitSetPresentationMode: (mode: string) => void;
  webkitExitFullscreen: () => void;
};

const createVideoScene = () => {
  const calls: string[] = [];
  const doc = Object.assign(new EventTarget(), {
    fullscreenElement: null as unknown,
    pictureInPictureElement: null as unknown,
    exitFullscreen: async () => {
      calls.push("exitFullscreen");
    },
    exitPictureInPicture: async () => {
      calls.push("exitPictureInPicture");
    },
  }) as FakeDocument;
  const video = Object.assign(new EventTarget(), {
    pause: () => {
      calls.push("pause");
    },
    webkitSetPresentationMode: (mode: string) => {
      calls.push(`presentation:${mode}`);
    },
    webkitExitFullscreen: () => {
      calls.push("webkitExitFullscreen");
    },
  }) as FakeVideo;
  const playerElement = new EventTarget();
  return { calls, doc, video, playerElement };
};

test("the bare video element is fullscreen only when it alone fills the screen", () => {
  const { doc, video, playerElement } = createVideoScene();
  assert.equal(isBareVideoFullscreen(doc, video), false);
  doc.fullscreenElement = playerElement;
  assert.equal(isBareVideoFullscreen(doc, video), false);
  doc.fullscreenElement = video;
  assert.equal(isBareVideoFullscreen(doc, video), true);
  doc.fullscreenElement = null;
  doc.webkitFullscreenElement = video;
  assert.equal(isBareVideoFullscreen(doc, video), true);
  doc.webkitFullscreenElement = null;
  video.webkitDisplayingFullscreen = true;
  assert.equal(isBareVideoFullscreen(doc, video), true);
});

test("the bare video in fullscreen is paused and taken out of fullscreen", () => {
  const { calls, doc, video, playerElement } = createVideoScene();
  const stop = guardOnScreenWatermarkVideo({ document: doc, video });

  // The player's own fullscreen keeps the overlay: nothing happens.
  doc.fullscreenElement = playerElement;
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.deepEqual(calls, []);

  doc.fullscreenElement = video;
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.deepEqual(calls, ["pause", "exitFullscreen"]);

  calls.length = 0;
  doc.dispatchEvent(new Event("webkitfullscreenchange"));
  assert.deepEqual(calls, ["pause", "exitFullscreen"]);

  stop();
  calls.length = 0;
  doc.dispatchEvent(new Event("fullscreenchange"));
  assert.deepEqual(calls, []);
});

test("picture-in-picture and the device's own player are left at once, paused", () => {
  const { calls, doc, video } = createVideoScene();
  const stop = guardOnScreenWatermarkVideo({ document: doc, video });

  doc.pictureInPictureElement = video;
  video.dispatchEvent(new Event("enterpictureinpicture"));
  assert.deepEqual(calls, ["pause", "exitPictureInPicture"]);

  calls.length = 0;
  video.dispatchEvent(new Event("webkitbeginfullscreen"));
  assert.deepEqual(calls, ["pause", "webkitExitFullscreen"]);

  calls.length = 0;
  video.webkitPresentationMode = "picture-in-picture";
  video.dispatchEvent(new Event("webkitpresentationmodechanged"));
  assert.deepEqual(calls, ["pause", "presentation:inline"]);

  calls.length = 0;
  video.webkitPresentationMode = "inline";
  video.dispatchEvent(new Event("webkitpresentationmodechanged"));
  assert.deepEqual(calls, []);

  stop();
  video.dispatchEvent(new Event("enterpictureinpicture"));
  video.dispatchEvent(new Event("webkitbeginfullscreen"));
  assert.deepEqual(calls, []);
});

test("a video already in fullscreen or picture-in-picture is caught when the guard starts", () => {
  const { calls, doc, video } = createVideoScene();
  doc.fullscreenElement = video;
  doc.pictureInPictureElement = video;
  const stop = guardOnScreenWatermarkVideo({ document: doc, video });
  assert.deepEqual(calls, [
    "pause",
    "exitFullscreen",
    "pause",
    "exitPictureInPicture",
  ]);
  stop();
});

const readSource = (relativePath: string): string =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

const parseTsx = (relativePath: string): ts.SourceFile =>
  ts.createSourceFile(
    relativePath,
    readSource(relativePath),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

type JsxNode = ts.JsxElement | ts.JsxSelfClosingElement;

const isJsxNode = (node: ts.Node): node is JsxNode =>
  ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);

const attributesOf = (node: JsxNode): ts.JsxAttributes =>
  ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes;

const tagOf = (node: JsxNode, sourceFile: ts.SourceFile): string =>
  (ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName).getText(
    sourceFile,
  );

const findJsxWithAttribute = (
  sourceFile: ts.SourceFile,
  attribute: string,
): JsxNode[] => {
  const found: JsxNode[] = [];
  const visit = (node: ts.Node) => {
    if (
      isJsxNode(node) &&
      attributesOf(node).properties.some(
        (property) =>
          ts.isJsxAttribute(property) &&
          property.name.getText(sourceFile) === attribute,
      )
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

const descendantTags = (node: JsxNode, sourceFile: ts.SourceFile): string[] => {
  const tags: string[] = [];
  const visit = (child: ts.Node) => {
    if (isJsxNode(child)) tags.push(tagOf(child, sourceFile));
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return tags;
};

const IMAGE_VIEWER = "src/components/documents/renderers/ImageViewer.tsx";
const VIDEO_VIEWER = "src/components/documents/renderers/VideoViewer.tsx";
const DOCUMENT_RENDERER = "src/components/documents/DocumentRenderer.tsx";
const VIEWER = "src/components/documents/Viewer.tsx";

test("the image and its overlay share the zoom wrapper, so every zoom scales the mark", () => {
  const sourceFile = parseTsx(IMAGE_VIEWER);
  const wrappers = findJsxWithAttribute(sourceFile, "data-dk-image-zoom");
  assert.equal(wrappers.length, 1);
  const [wrapper] = wrappers;
  const wrapperSource = wrapper.getText(sourceFile);
  assert.match(wrapperSource, /transform: `scale\(\$\{zoomFactor\}\)`/);
  const tags = descendantTags(wrapper, sourceFile);
  assert.ok(tags.includes("img"));
  assert.ok(tags.includes("OnScreenWatermark"));

  const source = readSource(IMAGE_VIEWER);
  assert.equal(source.match(/<img\b/g)?.length, 1);
  assert.match(wrapperSource, /\{mediaAllowed \? \(\s*<img\b/);
  assert.match(
    source,
    /const mediaAllowed =\s*gate\.state === "ready" \|\| gate\.state === "not_required";/,
  );
  assert.match(
    source,
    /gate\.state === "failed"[\s\S]*?<OnScreenWatermarkFailure/,
  );
});

test("the video overlay sits inside the video.js player element", () => {
  const sourceFile = parseTsx(VIDEO_VIEWER);
  const players = findJsxWithAttribute(sourceFile, "data-vjs-player");
  assert.equal(players.length, 1);
  const tags = descendantTags(players[0], sourceFile).filter(
    (tag) => tag === "video" || tag === "OnScreenWatermark",
  );
  assert.deepEqual(tags, ["video", "OnScreenWatermark"]);
});

test("the video gets its source only after the gate opens", () => {
  const source = readSource(VIDEO_VIEWER);
  // The player is created without a source...
  assert.doesNotMatch(source, /\bsources:/);
  // ...and given one in a single place, once the gate allows it.
  assert.equal(source.match(/\.src\(/g)?.length, 1);
  assert.match(
    source,
    /if \(!player \|\| !mediaAllowed\) return undefined;\s*player\.src\(/,
  );
  assert.match(
    source,
    /const mediaAllowed =\s*gate\.state === "ready" \|\| gate\.state === "not_required";/,
  );
  assert.match(
    source,
    /gate\.state === "failed"[\s\S]*?<OnScreenWatermarkFailure/,
  );
});

test("watermark links lock picture-in-picture, casting and the bare video's fullscreen", () => {
  const source = readSource(VIDEO_VIEWER);
  assert.match(
    source,
    /onScreenWatermarkPlayerOptions\(\{\s*elementFullscreen: supportsElementFullscreen\(document\),?\s*\}\)/,
  );
  assert.match(source, /guardOnScreenWatermarkVideo\(\{/);
  assert.match(source, /disablePictureInPicture=\{watermarkRequired\}/);
  assert.match(source, /disableRemotePlayback=\{watermarkRequired\}/);
  assert.match(
    source,
    /x-webkit-airplay=\{watermarkRequired \? "deny" : undefined\}/,
  );
  // A mark that stops drawing stops the video before V3 replaces it.
  assert.match(source, /if \(gate\.state === "failed"\) player\?\.pause\(\);/);
});

test("only public watermark links to images and video get the on-screen gate", () => {
  const viewer = readSource(VIEWER);
  assert.match(
    viewer,
    /accessMode === "public" &&\s*watermarkRequired &&\s*publicAccess &&\s*watermarkModeForFileType\(ext\) === "on_screen"/,
  );
  assert.match(
    viewer,
    /<DocumentRenderer[\s\S]*?watermark=\{onScreenWatermark\}[\s\S]*?\/>/,
  );

  const renderer = readSource(DOCUMENT_RENDERER);
  assert.match(
    renderer,
    /<ImageViewer[^/]*?watermark=\{watermark\}[\s\S]*?\/>/,
  );
  assert.match(
    renderer,
    /<VideoViewer[^/]*?watermark=\{watermark\}[\s\S]*?\/>/,
  );
  const audio = renderer.match(/<AudioViewer[\s\S]*?\/>/)?.[0] ?? "";
  assert.ok(audio.length > 0);
  assert.doesNotMatch(audio, /watermark/);
});
