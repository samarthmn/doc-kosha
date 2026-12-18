"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ROOM_ZIP_REFUSAL_CODES,
  type BackgroundZipAvailability,
  type RoomZipFileResponse,
  type RoomZipJobView,
  type RoomZipScope,
} from "@/modules/room-zip/types";

/**
 * The browser side of a background room ZIP (Sprint 3, task 16): offer it
 * when the direct ZIP is too large, start it, follow its progress, download
 * it, and say why when it can't be made. Used by the member's room page and
 * the public room viewer; the server decides everything, the hook only shows
 * it.
 */

export type RoomZipEndpoints = {
  request: string;
  status: string;
  file: string;
};

export type RoomZipRefusal =
  | "tooManyFiles"
  | "tooManyBytes"
  | "ipWatermark"
  | "backgroundUnavailable"
  | "accessLost"
  | "downloadsDisabled"
  | "outOfDate"
  | "requestFailed";

export type RoomZipPanelState =
  | { phase: "hidden" }
  | { phase: "offer"; scope: RoomZipScope; folderId: string | null }
  | { phase: "requesting"; scope: RoomZipScope; folderId: string | null }
  | {
      phase: "job";
      job: RoomZipJobView;
      /** The last status check failed; checks go on. */
      statusError: boolean;
      downloading: boolean;
      downloadFailed: boolean;
    }
  | {
      phase: "refused";
      refusal: RoomZipRefusal;
      scope: RoomZipScope;
      folderId: string | null;
      maxFiles: number | null;
      maxBytes: number | null;
    };

const POLL_INTERVAL_MS = 3_000;
const POLL_INTERVAL_AFTER_ERROR_MS = 10_000;

type ErrorBody = {
  error?: unknown;
  code?: unknown;
  maxFiles?: unknown;
  maxBytes?: unknown;
};

const readJson = async (res: Response): Promise<unknown> =>
  res.json().catch(() => null);

const refusalFor = (status: number, body: ErrorBody | null): RoomZipRefusal => {
  switch (body?.code) {
    case ROOM_ZIP_REFUSAL_CODES.tooManyFiles:
      return "tooManyFiles";
    case ROOM_ZIP_REFUSAL_CODES.tooManyBytes:
      return "tooManyBytes";
    case ROOM_ZIP_REFUSAL_CODES.ipWatermark:
      return "ipWatermark";
    case ROOM_ZIP_REFUSAL_CODES.backgroundUnavailable:
      return "backgroundUnavailable";
    case ROOM_ZIP_REFUSAL_CODES.outOfDate:
      return "outOfDate";
    default:
      break;
  }
  if (status === 403 && body?.error === "Downloads disabled") {
    return "downloadsDisabled";
  }
  if (status === 401 || status === 403 || status === 410) return "accessLost";
  return "requestFailed";
};

const isJobView = (value: unknown): value is RoomZipJobView =>
  Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as RoomZipJobView).jobId === "string" &&
    typeof (value as RoomZipJobView).state === "string",
  );

const readJob = (body: unknown): RoomZipJobView | null => {
  const job = (body as { job?: unknown } | null)?.job;
  return isJobView(job) ? job : null;
};

export const useRoomZipJob = (options: {
  endpoints: RoomZipEndpoints;
  /** Sent with every call, e.g. `{ dataRoomId }` or `{ linkId, dataRoomId }`. */
  body: Record<string, string>;
  /** Look for the requester's earlier ZIP of this room on mount. */
  resumeOnMount?: boolean;
}) => {
  const { endpoints, resumeOnMount = true } = options;
  const bodyKey = JSON.stringify(options.body);
  const [state, setState] = useState<RoomZipPanelState>({ phase: "hidden" });
  const stateRef = useRef(state);
  const mountedRef = useRef(true);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const post = useCallback(
    (url: string, extra: Record<string, unknown>) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        cache: "no-store",
        body: JSON.stringify({ ...JSON.parse(bodyKey), ...extra }),
      }),
    [bodyKey],
  );

  const showJob = useCallback((job: RoomZipJobView) => {
    setState({
      phase: "job",
      job,
      statusError: false,
      downloading: false,
      downloadFailed: false,
    });
  }, []);

  const refuse = useCallback(
    (
      refusal: RoomZipRefusal,
      scope: RoomZipScope,
      folderId: string | null,
      body?: ErrorBody | null,
    ) => {
      setState({
        phase: "refused",
        refusal,
        scope,
        folderId,
        maxFiles: typeof body?.maxFiles === "number" ? body.maxFiles : null,
        maxBytes: typeof body?.maxBytes === "number" ? body.maxBytes : null,
      });
    },
    [],
  );

  /** The direct ZIP was too large: offer a background ZIP, or say why not. */
  const offer = useCallback(
    (
      scope: RoomZipScope,
      folderId: string | null,
      availability: BackgroundZipAvailability | null,
    ) => {
      if (availability === "unavailable") {
        refuse("backgroundUnavailable", scope, folderId);
        return;
      }
      if (availability === "ip_watermark") {
        refuse("ipWatermark", scope, folderId);
        return;
      }
      if (availability === "too_many_files") {
        refuse("tooManyFiles", scope, folderId);
        return;
      }
      setState({ phase: "offer", scope, folderId });
    },
    [refuse],
  );

  const request = useCallback(
    async (scope: RoomZipScope, folderId: string | null) => {
      setState({ phase: "requesting", scope, folderId });
      try {
        const res = await post(endpoints.request, { scope, folderId });
        const body = await readJson(res);
        if (!mountedRef.current) return;
        const job = res.ok ? readJob(body) : null;
        if (job) {
          showJob(job);
          return;
        }
        refuse(
          refusalFor(res.status, body as ErrorBody | null),
          scope,
          folderId,
          body as ErrorBody | null,
        );
      } catch {
        if (mountedRef.current) refuse("requestFailed", scope, folderId);
      }
    },
    [endpoints.request, post, refuse, showJob],
  );

  /** Ask again for the same selection (a failed or expired ZIP). */
  const retry = useCallback(() => {
    const current = stateRef.current;
    if (current.phase === "job") {
      void request(current.job.scope, current.job.folderId);
    } else if (current.phase === "refused" || current.phase === "offer") {
      void request(current.scope, current.folderId);
    }
  }, [request]);

  const refreshStatus = useCallback(
    async (jobId: string | null): Promise<"stop" | "again" | "error"> => {
      try {
        const res = await post(endpoints.status, jobId ? { jobId } : {});
        const body = await readJson(res);
        if (!mountedRef.current) return "stop";
        if (!res.ok) {
          if ([401, 403, 404, 410].includes(res.status)) {
            const current = stateRef.current;
            if (current.phase === "job") {
              refuse(
                refusalFor(res.status, body as ErrorBody | null),
                current.job.scope,
                current.job.folderId,
              );
            }
            return "stop";
          }
          setState((current) =>
            current.phase === "job"
              ? { ...current, statusError: true }
              : current,
          );
          return "error";
        }
        const job = readJob(body);
        if (!job) return "stop";
        setState((current) =>
          current.phase === "job"
            ? { ...current, job, statusError: false }
            : current.phase === "hidden" && !jobId
              ? {
                  phase: "job",
                  job,
                  statusError: false,
                  downloading: false,
                  downloadFailed: false,
                }
              : current,
        );
        return job.state === "preparing" ? "again" : "stop";
      } catch {
        if (!mountedRef.current) return "stop";
        setState((current) =>
          current.phase === "job" ? { ...current, statusError: true } : current,
        );
        return "error";
      }
    },
    [endpoints.status, post, refuse],
  );

  // An earlier ZIP of this room that is still being prepared or ready.
  useEffect(() => {
    if (!resumeOnMount) return;
    void refreshStatus(null);
  }, [refreshStatus, resumeOnMount]);

  // Follow a job while it is being prepared.
  const preparingJobId =
    state.phase === "job" && state.job.state === "preparing"
      ? state.job.jobId
      : null;
  useEffect(() => {
    if (!preparingJobId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (delayMs: number) => {
      timer = setTimeout(async () => {
        if (cancelled) return;
        const outcome = await refreshStatus(preparingJobId);
        if (cancelled || outcome === "stop") return;
        schedule(
          outcome === "error" ? POLL_INTERVAL_AFTER_ERROR_MS : POLL_INTERVAL_MS,
        );
      }, delayMs);
    };
    schedule(POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [preparingJobId, refreshStatus]);

  const download = useCallback(async () => {
    const current = stateRef.current;
    if (current.phase !== "job" || current.job.state !== "ready") return;
    const { job } = current;
    setState({ ...current, downloading: true, downloadFailed: false });
    try {
      const res = await post(endpoints.file, { jobId: job.jobId });
      const body = await readJson(res);
      if (!mountedRef.current) return;
      if (res.ok) {
        const file = body as Partial<RoomZipFileResponse> | null;
        if (typeof file?.url === "string") {
          // The URL answers with `Content-Disposition: attachment`, so the
          // browser downloads the archive and the page stays.
          window.location.assign(file.url);
          setState((s) =>
            s.phase === "job" ? { ...s, downloading: false } : s,
          );
          return;
        }
      }
      const errorBody = body as ErrorBody | null;
      if (
        res.status === 410 &&
        errorBody?.code === ROOM_ZIP_REFUSAL_CODES.expired
      ) {
        setState((s) =>
          s.phase === "job"
            ? { ...s, downloading: false, job: { ...s.job, state: "expired" } }
            : s,
        );
        return;
      }
      if (
        [401, 403, 410].includes(res.status) ||
        errorBody?.code === ROOM_ZIP_REFUSAL_CODES.outOfDate
      ) {
        refuse(
          refusalFor(res.status, errorBody),
          job.scope,
          job.folderId,
          errorBody,
        );
        return;
      }
      setState((s) =>
        s.phase === "job"
          ? { ...s, downloading: false, downloadFailed: true }
          : s,
      );
    } catch {
      if (!mountedRef.current) return;
      setState((s) =>
        s.phase === "job"
          ? { ...s, downloading: false, downloadFailed: true }
          : s,
      );
    }
  }, [endpoints.file, post, refuse]);

  const dismiss = useCallback(() => setState({ phase: "hidden" }), []);

  return { state, offer, request, retry, download, dismiss };
};

/** Reads the direct ZIP's 413 answer: is a background ZIP possible? */
export const readBackgroundZipAvailability = (
  body: unknown,
): BackgroundZipAvailability | null => {
  const value = (body as { backgroundZip?: unknown } | null)?.backgroundZip;
  return value === "available" ||
    value === "unavailable" ||
    value === "ip_watermark" ||
    value === "too_many_files"
    ? value
    : null;
};
