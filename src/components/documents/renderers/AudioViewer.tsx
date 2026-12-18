"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import type { PublicViewerTrackingHandlers } from "@/hooks/usePublicViewerTracking";
import {
  MEDIA_SECTION_SECONDS,
  mediaSectionDurationMs,
} from "@/lib/analytics/reportedDuration";
import UnsupportedWithDownload from "@/components/documents/renderers/UnsupportedWithDownload";
import type { PreviewFallback } from "@/lib/previewFailure";
import { usePublicMessages } from "@/modules/public-links/PublicMessagesContext";
import { MusicNote } from "@phosphor-icons/react";

interface AudioViewerProps {
  src: string;
  ext: string;
  fileName?: string;
  className?: string;
  tracking?: PublicViewerTrackingHandlers;
  /** The fallback obeys the link's download setting (DK-17). */
  allowDownload?: boolean;
  /** Public links: V1 or V2 when the file can't play. */
  previewFallback?: PreviewFallback | null;
}

const audioMimeFor = (ext: string): string =>
  ext === "mp3"
    ? "audio/mpeg"
    : ext === "wav"
      ? "audio/wav"
      : ext === "ogg"
        ? "audio/ogg"
        : ext === "aac"
          ? "audio/aac"
          : "";

const browserCanPlay = (ext: string): boolean => {
  if (typeof document === "undefined") return false;
  const mime = audioMimeFor(ext);
  return mime
    ? document.createElement("audio").canPlayType(mime) !== ""
    : false;
};

const AudioViewer: React.FC<AudioViewerProps> = ({
  src,
  ext,
  fileName,
  className,
  tracking,
  allowDownload = true,
  previewFallback = null,
}) => {
  const messages = usePublicMessages();
  const [duration, setDuration] = useState<number | undefined>();
  const sentBuckets = useRef<Set<number>>(new Set());
  const bucketStartTs = useRef<number>(Date.now());
  const activeBucketRef = useRef<number>(0);
  const normalizedExt = ext.toLowerCase();
  // Checked on the first render (this player only mounts in the browser), so
  // a playable file never flashes the fallback first.
  const [canInlinePlay, setCanInlinePlay] = useState(() =>
    browserCanPlay(normalizedExt),
  );
  const [playbackFailedSrc, setPlaybackFailedSrc] = useState<string | null>(
    null,
  );

  useEffect(() => {
    setCanInlinePlay(browserCanPlay(normalizedExt));
  }, [normalizedExt]);

  const displayName = fileName || messages.viewer.resources.audio.label;
  const canPlay = useMemo(() => canInlinePlay, [canInlinePlay]);

  const flushBucket = useCallback(
    (bucket: number) => {
      if (!tracking?.trackMediaBucket) return;
      if (bucket < 0) return;
      if (sentBuckets.current.has(bucket)) return;
      const elapsed = mediaSectionDurationMs(bucketStartTs.current, Date.now());
      if (elapsed <= 0) return;
      sentBuckets.current.add(bucket);
      bucketStartTs.current = Date.now();
      const promise = tracking.trackMediaBucket(bucket, elapsed);
      if (promise) {
        void promise.catch((error) => {
          console.error("[Analytics] Failed to record media bucket", error);
        });
      }
    },
    [tracking],
  );

  useEffect(() => {
    return () => {
      flushBucket(activeBucketRef.current);
    };
  }, [flushBucket]);
  const fmt = (s?: number) =>
    typeof s === "number" && isFinite(s)
      ? `${Math.floor(s / 60)}:${`${Math.floor(s % 60)}`.padStart(2, "0")}`
      : "—";

  /**
   * Section time tracking for audio playback analytics
   *
   * Uses same bucketing strategy as video (5-second intervals) to track listening patterns.
   * See VideoViewer for detailed explanation of the bucketing algorithm.
   */
  const currentBucket = (t: number) =>
    Math.floor(t / MEDIA_SECTION_SECONDS) * MEDIA_SECTION_SECONDS;

  // A public file that can't play (an unsupported or damaged file) shows V1
  // or V2; the owner keeps the browser's own player state on an error.
  if (!canPlay || (previewFallback && playbackFailedSrc === src)) {
    return (
      <UnsupportedWithDownload
        src={src}
        message={messages.player.audioUnsupported(ext)}
        className={className}
        allowDownload={allowDownload}
        previewFallback={previewFallback}
        tracking={tracking}
      />
    );
  }

  return (
    <div
      className={cn(
        "flex h-full items-center justify-center bg-muted/25 p-3 md:p-5",
        className,
      )}
    >
      <div className="dk-nocturne-surface relative w-full max-w-2xl overflow-hidden rounded-lg">
        <div
          className="absolute inset-x-0 top-0 h-px bg-primary/60"
          aria-hidden="true"
        />
        <div className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex size-8 shrink-0 items-center justify-center rounded border border-primary/25 bg-primary/8 text-primary">
              <MusicNote className="h-4 w-4" aria-hidden />
            </div>
            <span className="truncate text-sm font-medium" title={displayName}>
              {displayName}
            </span>
          </div>
          <div className="font-mono text-xs text-muted-foreground">
            {fmt(duration)}
          </div>
        </div>
        <div className="bg-card/40 p-4">
          <audio
            src={src}
            controls
            preload="metadata"
            // The browser's own player menu offers no download either when
            // the link allows none.
            controlsList={allowDownload ? undefined : "nodownload"}
            className="mx-auto block w-full max-w-xl"
            onError={() => setPlaybackFailedSrc(src)}
            onLoadedMetadata={(e) => {
              setDuration(e.currentTarget.duration);
              sentBuckets.current.clear();
              bucketStartTs.current = Date.now();
              activeBucketRef.current = 0;
            }}
            onTimeUpdate={(e) => {
              if (!tracking?.trackMediaBucket) return;
              const a = e.currentTarget;
              const b = currentBucket(a.currentTime);
              activeBucketRef.current = b;
              const previous = b - MEDIA_SECTION_SECONDS;
              if (previous >= 0 && !sentBuckets.current.has(previous)) {
                flushBucket(previous);
              }
            }}
            onPlay={() => {
              // Waiting before play, or a pause, never counts as listening.
              bucketStartTs.current = Date.now();
            }}
            onPause={(e) => {
              if (!tracking?.trackMediaBucket) return;
              const a = e.currentTarget;
              const b = currentBucket(a.currentTime);
              flushBucket(b);
            }}
            onSeeking={(e) => {
              if (!tracking?.trackMediaBucket) return;
              const a = e.currentTarget;
              const b = currentBucket(a.currentTime);
              flushBucket(b);
            }}
            onEnded={(e) => {
              if (!tracking?.trackMediaBucket) return;
              const a = e.currentTarget;
              const b = currentBucket(a.currentTime);
              flushBucket(b);
            }}
          />
        </div>
      </div>
    </div>
  );
};

export default AudioViewer;
