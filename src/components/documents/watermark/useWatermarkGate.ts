"use client";

import { useCallback, useEffect, useReducer } from "react";

/**
 * The on-screen watermark gate (DK-13, decision 20). On a watermark link an
 * image or video gets its source only once the mark is drawn over it
 * (`ready`) or when the link needs no mark (`not_required`). A route error, no
 * answer within 5 seconds, an answer without lines, or an overlay that cannot
 * draw gives `failed`, and the viewer shows V3 instead of the file.
 */
export type WatermarkGateState =
  "not_required" | "loading" | "ready" | "failed";

export type WatermarkGateInput = {
  required: boolean;
  linkId: string;
  documentId: string;
  /** Room links send the room too: the access cookie belongs to the room. */
  dataRoomId?: string | null;
};

/** The link and file an on-screen mark is asked for. */
export type OnScreenWatermarkTarget = {
  linkId: string;
  documentId: string;
  dataRoomId?: string | null;
};

export type WatermarkGateModel = {
  key: string;
  state: WatermarkGateState;
  lines: string[];
};

export type WatermarkGateAction =
  | { type: "reset"; input: WatermarkGateInput }
  | { type: "answer"; key: string; body: unknown }
  | { type: "route_error"; key: string }
  | { type: "timeout"; key: string }
  | { type: "drawn"; key: string; ok: boolean };

export type WatermarkGateRuntime = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type WatermarkGate = {
  state: WatermarkGateState;
  lines: string[];
  /** The overlay reports here whether the mark is on screen. */
  onDrawn: (ok: boolean) => void;
};

export const WATERMARK_ROUTE_PATH = "/api/public/links/watermark";

/** The mark must be on screen this long after asking, or the file stays hidden. */
export const WATERMARK_GATE_TIMEOUT_MS = 5_000;

// The burned-in payload's own limits (`WatermarkPayloadSchema`).
const MAX_LINES = 16;
const MAX_LINE_LENGTH = 2_048;

const NO_LINES: string[] = [];

export const watermarkGateKey = (input: WatermarkGateInput): string =>
  input.required
    ? `${input.linkId}:${input.documentId}:${input.dataRoomId ?? ""}`
    : "not_required";

export const initialWatermarkGate = (
  input: WatermarkGateInput,
): WatermarkGateModel => ({
  key: watermarkGateKey(input),
  state: input.required ? "loading" : "not_required",
  lines: NO_LINES,
});

/** The lines of an `{ apply: true, lines }` answer, or null for any other answer. */
export const watermarkLinesFromAnswer = (body: unknown): string[] | null => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { apply, lines } = body as { apply?: unknown; lines?: unknown };
  if (apply !== true || !Array.isArray(lines)) return null;
  const usable: string[] = [];
  for (const line of lines) {
    if (typeof line !== "string") return null;
    const trimmed = line.trim();
    if (!trimmed) continue;
    usable.push(trimmed.slice(0, MAX_LINE_LENGTH));
    if (usable.length === MAX_LINES) break;
  }
  return usable.length > 0 ? usable : null;
};

const failed = (model: WatermarkGateModel): WatermarkGateModel =>
  model.state === "failed"
    ? model
    : { key: model.key, state: "failed", lines: NO_LINES };

export const watermarkGateReducer = (
  model: WatermarkGateModel,
  action: WatermarkGateAction,
): WatermarkGateModel => {
  if (action.type === "reset") {
    return watermarkGateKey(action.input) === model.key
      ? model
      : initialWatermarkGate(action.input);
  }
  // A late update for another link or file never touches this one.
  if (action.key !== model.key) return model;
  // `not_required` and `failed` are final.
  if (model.state === "not_required" || model.state === "failed") return model;

  switch (action.type) {
    case "answer": {
      if (model.state !== "loading" || model.lines.length > 0) return model;
      const lines = watermarkLinesFromAnswer(action.body);
      return lines ? { ...model, lines } : failed(model);
    }
    case "route_error":
    case "timeout":
      // Once the mark is on screen the limit no longer applies.
      return model.state === "loading" ? failed(model) : model;
    case "drawn":
      if (!action.ok) return failed(model);
      return model.state === "loading" && model.lines.length > 0
        ? { ...model, state: "ready" }
        : model;
    default:
      return model;
  }
};

/**
 * Asks the watermark route for the mark and reports to `dispatch`. Returns
 * the cleanup: after it nothing is dispatched, the request is aborted and the
 * timer cleared. A link that needs no mark makes no request.
 */
export const startWatermarkGate = (
  input: WatermarkGateInput,
  dispatch: (action: WatermarkGateAction) => void,
  runtime: WatermarkGateRuntime,
): (() => void) => {
  if (!input.required) return () => undefined;

  const key = watermarkGateKey(input);
  let active = true;
  const send = (action: WatermarkGateAction) => {
    if (active) dispatch(action);
  };
  const controller =
    typeof AbortController === "undefined" ? null : new AbortController();
  const timer = runtime.setTimeout(
    () => send({ type: "timeout", key }),
    WATERMARK_GATE_TIMEOUT_MS,
  );

  const requestBody: Record<string, string> = {
    linkId: input.linkId,
    documentId: input.documentId,
  };
  if (input.dataRoomId) requestBody.dataRoomId = input.dataRoomId;

  const ask = async () => {
    try {
      const response = await runtime.fetch(WATERMARK_ROUTE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify(requestBody),
        signal: controller?.signal,
      });
      if (!response.ok) {
        send({ type: "route_error", key });
        return;
      }
      const body: unknown = await response.json();
      send({ type: "answer", key, body });
    } catch {
      send({ type: "route_error", key });
    }
  };
  void ask();

  return () => {
    active = false;
    runtime.clearTimeout(timer);
    controller?.abort();
  };
};

const browserRuntime: WatermarkGateRuntime = {
  fetch: (url, init) => window.fetch(url, init),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
};

export const useWatermarkGate = (input: WatermarkGateInput): WatermarkGate => {
  const { required, linkId, documentId } = input;
  const dataRoomId = input.dataRoomId ?? null;
  const key = watermarkGateKey({ required, linkId, documentId, dataRoomId });
  const [model, dispatch] = useReducer(
    watermarkGateReducer,
    { required, linkId, documentId, dataRoomId },
    initialWatermarkGate,
  );

  useEffect(() => {
    const target = { required, linkId, documentId, dataRoomId };
    dispatch({ type: "reset", input: target });
    return startWatermarkGate(target, dispatch, browserRuntime);
  }, [dataRoomId, documentId, linkId, required]);

  // Until the reset lands, a new file or link starts closed, never open.
  const current =
    model.key === key
      ? model
      : initialWatermarkGate({ required, linkId, documentId, dataRoomId });

  const onDrawn = useCallback(
    (ok: boolean) => dispatch({ type: "drawn", key, ok }),
    [key],
  );

  return { state: current.state, lines: current.lines, onDrawn };
};
