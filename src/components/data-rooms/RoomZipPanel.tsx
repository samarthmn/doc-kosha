"use client";

import React, { useEffect, useId, useRef } from "react";
import {
  ArrowClockwise,
  CircleNotch,
  DownloadSimple,
  FileZip,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { SurfaceCard } from "@/components/ui/surface-card";
import {
  BACKGROUND_ZIP_MAX_BYTES,
  BACKGROUND_ZIP_MAX_FILES,
} from "@/lib/constants";
import { cn } from "@/lib/utils";
import type { PublicMessages } from "@/modules/public-links/i18n";
import type { RoomZipPanelState } from "@/hooks/useRoomZipJob";

type RoomZipPanelProps = {
  state: RoomZipPanelState;
  /** `roomZip.*` in the link's language (English for members). */
  messages: PublicMessages["roomZip"];
  closeLabel: string;
  /** Shown when the ready archive could not be handed out. */
  downloadFailedText: string;
  onRequest: (scope: "room" | "folder", folderId: string | null) => void;
  onRetry: () => void;
  onDownload: () => void;
  onDismiss: () => void;
  className?: string;
};

type PanelCopy = {
  tone: "neutral" | "busy" | "success" | "problem";
  title: string;
  description: string | null;
};

const refusalCopy = (
  state: Extract<RoomZipPanelState, { phase: "refused" }>,
  m: PublicMessages["roomZip"],
): PanelCopy => {
  switch (state.refusal) {
    case "tooManyFiles":
      return {
        tone: "problem",
        title: m.tooLargeTitle,
        description: m.tooManyFiles(state.maxFiles ?? BACKGROUND_ZIP_MAX_FILES),
      };
    case "tooManyBytes":
      return {
        tone: "problem",
        title: m.tooLargeTitle,
        description: m.tooManyBytes(state.maxBytes ?? BACKGROUND_ZIP_MAX_BYTES),
      };
    case "ipWatermark":
      return {
        tone: "problem",
        title: m.ipWatermarkRefused.title,
        description: m.ipWatermarkRefused.description,
      };
    case "backgroundUnavailable":
      return {
        tone: "problem",
        title: m.tooLargeTitle,
        description: m.backgroundUnavailable,
      };
    case "accessLost":
      return {
        tone: "problem",
        title: m.failedTitle,
        description: m.accessLost,
      };
    case "downloadsDisabled":
      return {
        tone: "problem",
        title: m.failedTitle,
        description: m.downloadsDisabled,
      };
    case "outOfDate":
      return {
        tone: "neutral",
        title: m.requestTitle,
        description: m.outOfDate,
      };
    case "requestFailed":
      return {
        tone: "problem",
        title: m.failedTitle,
        description: m.requestFailed,
      };
  }
};

const copyFor = (
  state: Exclude<RoomZipPanelState, { phase: "hidden" }>,
  m: PublicMessages["roomZip"],
  downloadFailedText: string,
): PanelCopy => {
  switch (state.phase) {
    case "offer":
      return {
        tone: "neutral",
        title: m.requestTitle,
        description: m.requestDescription,
      };
    case "requesting":
      return {
        tone: "busy",
        title: m.requestTitle,
        description: m.requestDescription,
      };
    case "refused":
      return refusalCopy(state, m);
    case "job": {
      const { job } = state;
      switch (job.state) {
        case "preparing":
          return {
            tone: "busy",
            title: m.preparingTitle,
            description: state.statusError
              ? m.statusCheckFailed
              : m.preparingDescription,
          };
        case "ready":
          return {
            tone: "success",
            title: m.readyTitle,
            description: state.downloadFailed
              ? downloadFailedText
              : m.readyDescription,
          };
        case "expired":
          return {
            tone: "neutral",
            title: m.requestTitle,
            description: m.expired,
          };
        case "failed":
          return {
            tone: "problem",
            title: m.failedTitle,
            description: m.failureReasons[job.reason ?? "generic"],
          };
      }
    }
  }
};

/**
 * The background room ZIP panel: the offer, progress ("{done} of {total}
 * files"), the ready download, and the reason when it can't be made, with a
 * retry where asking again can help. Shown only to the requester.
 */
export const RoomZipPanel: React.FC<RoomZipPanelProps> = ({
  state,
  messages: m,
  closeLabel,
  downloadFailedText,
  onRequest,
  onRetry,
  onDownload,
  onDismiss,
  className,
}) => {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const headingId = useId();
  const visible = state.phase !== "hidden";

  // Move focus to the panel when it appears, so keyboard and screen-reader
  // users land on it after choosing a download in the menu.
  useEffect(() => {
    if (visible) headingRef.current?.focus();
  }, [visible]);

  if (state.phase === "hidden") return null;
  const copy = copyFor(state, m, downloadFailedText);

  const job = state.phase === "job" ? state.job : null;
  const percent =
    job && job.total > 0 ? Math.round((job.done / job.total) * 100) : 0;
  const progressText =
    job && job.state === "preparing" && job.total > 0
      ? m.progress(job.done, job.total)
      : null;

  const canRetry =
    (state.phase === "job" &&
      ((job?.state === "failed" && job.recoverable) ||
        job?.state === "expired")) ||
    (state.phase === "refused" &&
      (state.refusal === "requestFailed" || state.refusal === "outOfDate"));

  return (
    <SurfaceCard
      role="region"
      aria-labelledby={headingId}
      data-dk-room-zip={state.phase === "job" ? state.job.state : state.phase}
      className={cn(
        "relative w-full overflow-hidden border-border/70 bg-card/85",
        className,
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "absolute inset-x-0 top-0 h-px",
          copy.tone === "problem"
            ? "bg-destructive/65"
            : copy.tone === "success"
              ? "bg-primary/70"
              : "bg-border",
        )}
      />
      <div className="flex flex-col gap-4 p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded border",
              copy.tone === "problem"
                ? "border-destructive/25 bg-destructive/8 text-destructive"
                : "border-border bg-muted/40 text-muted-foreground",
            )}
          >
            {copy.tone === "problem" ? (
              <WarningCircle className="size-5" aria-hidden="true" />
            ) : copy.tone === "busy" ? (
              <CircleNotch
                className="size-5 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <FileZip className="size-5" aria-hidden="true" />
            )}
          </div>
          <div
            className="min-w-0 flex-1 space-y-1"
            aria-live="polite"
            aria-atomic="true"
          >
            <h2
              id={headingId}
              ref={headingRef}
              tabIndex={-1}
              className="text-sm leading-snug font-medium text-pretty focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              {copy.title}
            </h2>
            {copy.description ? (
              <p className="text-sm text-pretty text-muted-foreground">
                {copy.description}
              </p>
            ) : null}
            {progressText ? (
              <p className="text-xs text-muted-foreground tabular-nums">
                {progressText}
              </p>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-mt-1 -mr-1 size-11 shrink-0 sm:size-9"
            onClick={onDismiss}
            aria-label={closeLabel}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>

        {job && job.state === "preparing" ? (
          <Progress
            value={percent}
            aria-label={m.progressLabel}
            aria-valuetext={progressText ?? undefined}
          />
        ) : null}

        {state.phase === "offer" || state.phase === "requesting" ? (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              className="h-11 w-full sm:h-9 sm:w-auto"
              disabled={state.phase === "requesting"}
              onClick={() => onRequest(state.scope, state.folderId)}
            >
              {state.phase === "requesting" ? (
                <CircleNotch
                  className="size-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <FileZip className="size-4" aria-hidden="true" />
              )}
              {state.phase === "requesting" ? m.requesting : m.requestButton}
            </Button>
          </div>
        ) : null}

        {job && job.state === "ready" ? (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              className="h-11 w-full sm:h-9 sm:w-auto"
              disabled={state.phase === "job" && state.downloading}
              onClick={onDownload}
            >
              {state.phase === "job" && state.downloading ? (
                <CircleNotch
                  className="size-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <DownloadSimple className="size-4" aria-hidden="true" />
              )}
              {m.download}
            </Button>
          </div>
        ) : null}

        {canRetry ? (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              variant="outline"
              className="h-11 w-full sm:h-9 sm:w-auto"
              onClick={onRetry}
            >
              <ArrowClockwise className="size-4" aria-hidden="true" />
              {job?.state === "expired" ||
              (state.phase === "refused" && state.refusal === "outOfDate")
                ? m.prepareAgain
                : m.retry}
            </Button>
          </div>
        ) : null}
      </div>
    </SurfaceCard>
  );
};
