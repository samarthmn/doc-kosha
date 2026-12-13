"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import videojs from "video.js";
import { cn } from "@/lib/utils";
import type { PublicViewerTrackingHandlers } from "@/hooks/usePublicViewerTracking";
import {
  MEDIA_SECTION_SECONDS,
  mediaSectionDurationMs,
} from "@/lib/analytics/reportedDuration";
import UnsupportedWithDownload from "@/components/documents/renderers/UnsupportedWithDownload";
import type { PreviewFallback } from "@/lib/previewFailure";
import {
  usePublicLanguage,
  usePublicMessages,
} from "@/modules/public-links/PublicMessagesContext";
import { CircleNotch, FilmStrip } from "@phosphor-icons/react";
import {
  OnScreenWatermark,
  OnScreenWatermarkFailure,
} from "@/components/documents/watermark/OnScreenWatermark";
import {
  useWatermarkGate,
  type OnScreenWatermarkTarget,
} from "@/components/documents/watermark/useWatermarkGate";
import {
  guardOnScreenWatermarkVideo,
  onScreenWatermarkPlayerOptions,
  supportsElementFullscreen,
} from "@/components/documents/watermark/videoWatermarkRules";
import "video.js/dist/video-js.css";
import "@/styles/videojs.css";

interface VideoViewerProps {
  src: string;
  ext: string;
  fileName?: string;
  className?: string;
  tracking?: PublicViewerTrackingHandlers;
  allowDownload?: boolean;
  /** A watermark link: the video plays only under its on-screen mark. */
  watermark?: OnScreenWatermarkTarget | null;
  /** Public links: V1 or V2 when the video can't play (DK-17). */
  previewFallback?: PreviewFallback | null;
}
const INLINE_PLAYABLE_VIDEO_EXTS = new Set(["mp4", "webm"]);

const browserCanPlayInline = (ext: string): boolean => {
  if (!INLINE_PLAYABLE_VIDEO_EXTS.has(ext)) return false;
  if (typeof document === "undefined") return false;
  const mime = ext === "mp4" ? "video/mp4" : ext === "webm" ? "video/webm" : "";
  return mime
    ? document.createElement("video").canPlayType(mime) !== ""
    : false;
};

type VideoPlayerInstance = ReturnType<typeof videojs>;
type VideoPlayerOptions = Parameters<typeof videojs>[1];

const VideoViewer: React.FC<VideoViewerProps> = ({
  src,
  ext,
  fileName,
  className,
  tracking,
  allowDownload = true,
  watermark = null,
  previewFallback = null,
}) => {
  const { player: playerMessages, viewer: viewerMessages } =
    usePublicMessages();
  // Always named, so video.js never falls back to the browser's language.
  const playerLanguage = usePublicLanguage();
  const videoJsLabels = playerMessages.videoJs;
  const { unableToPlayVideo } = playerMessages;
  const [meta, setMeta] = useState<{
    duration?: number;
    w?: number;
    h?: number;
  }>({});
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const sentBuckets = useRef<Set<number>>(new Set());
  const bucketStartTs = useRef<number>(Date.now());
  const activeBucketRef = useRef<number>(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<VideoPlayerInstance | null>(null);
  const normalizedExt = ext.toLowerCase();
  // Checked on the first render (this player only mounts in the browser), so
  // a playable video never flashes the fallback first.
  const [canInlinePlay, setCanInlinePlay] = useState(() =>
    browserCanPlayInline(normalizedExt),
  );
  const inlineSupportedFormat = INLINE_PLAYABLE_VIDEO_EXTS.has(normalizedExt);
  // Formats that cannot play here keep their download fallback (no mark is
  // needed for a file that is not shown).
  const watermarkRequired = Boolean(watermark) && inlineSupportedFormat;
  const gate = useWatermarkGate({
    required: watermarkRequired,
    linkId: watermark?.linkId ?? "",
    documentId: watermark?.documentId ?? "",
    dataRoomId: watermark?.dataRoomId ?? null,
  });
  // Fail closed: the video gets its source only once the mark is on screen,
  // or when the link has no watermark.
  const mediaAllowed = gate.state === "ready" || gate.state === "not_required";
  const [player, setPlayer] = useState<VideoPlayerInstance | null>(null);

  useEffect(() => {
    setCanInlinePlay(browserCanPlayInline(normalizedExt));
  }, [normalizedExt]);

  const displayName = fileName || viewerMessages.resources.video.label;
  const canPlay = useMemo(
    () => inlineSupportedFormat && canInlinePlay,
    [canInlinePlay, inlineSupportedFormat],
  );

  const fmt = (s?: number) =>
    typeof s === "number" && isFinite(s)
      ? `${Math.floor(s / 60)}:${`${Math.floor(s % 60)}`.padStart(2, "0")}`
      : "—";

  /**
   * Section time tracking for video playback analytics
   *
   * Strategy: Track video engagement in 5-second buckets to capture viewing patterns
   * without overwhelming the analytics system with events.
   *
   * - currentBucket: Maps playback time to 5s boundaries (0, 5, 10, 15...)
   * - sentBuckets: Prevents duplicate events for the same bucket (handles seek/replay)
   * - bucketStartTs: Tracks when current bucket viewing started for duration calculation
   *
   * Events fire when:
   * 1. Crossing into a new 5s boundary (onTimeUpdate)
   * 2. User pauses (capture partial bucket if >0ms elapsed)
   * 3. User seeks to different position (capture current partial bucket first)
   *
   * Each report is play time, at most one 5s section (far below the server's
   * one-minute cap per report); paused time is not counted.
   */
  const currentBucket = (t: number) =>
    Math.floor(t / MEDIA_SECTION_SECONDS) * MEDIA_SECTION_SECONDS;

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

  useEffect(() => {
    if (!canPlay || !videoRef.current) {
      return undefined;
    }

    setErr(null);
    setLoading(true);

    // Watermark links: no picture-in-picture, and fullscreen only where the
    // player element itself goes fullscreen, so the mark goes with it.
    const lockdown = watermarkRequired
      ? onScreenWatermarkPlayerOptions({
          elementFullscreen: supportsElementFullscreen(document),
        })
      : null;

    // Created without a source: the source effect below adds it once the
    // watermark gate allows it.
    const options: VideoPlayerOptions = {
      language: playerLanguage,
      controls: true,
      autoplay: false,
      preload: "metadata",
      // Fill the (aspect-ratio-bounded) container instead of `fluid`, which
      // sizes the player by width and makes a portrait video taller than the
      // viewport — the container then clips its top/bottom. With `fill` + an
      // aspect-correct box + object-fit:contain, any orientation fits fully.
      fill: true,
      responsive: true,
      inactivityTimeout: 2000,
      controlBar: {
        volumePanel: { inline: false },
        ...lockdown?.controlBar,
      },
      ...(lockdown && {
        disablePictureInPicture: lockdown.disablePictureInPicture,
        enableDocumentPictureInPicture: lockdown.enableDocumentPictureInPicture,
        userActions: lockdown.userActions,
      }),
    };

    if (playerRef.current) {
      playerRef.current.dispose();
    }

    // A player reads its label dictionaries when it is created.
    videojs.addLanguage(playerLanguage, videoJsLabels);
    const player = videojs(videoRef.current, options);
    player.addClass("dk-video-player");
    playerRef.current = player;
    setPlayer(player);

    sentBuckets.current.clear();
    bucketStartTs.current = Date.now();
    activeBucketRef.current = 0;

    const handleLoadedMetadata = () => {
      const duration = player.duration();
      const w = player.videoWidth();
      const h = player.videoHeight();
      setMeta({
        duration: Number.isFinite(duration) ? duration : undefined,
        w: Number.isFinite(w) ? w : undefined,
        h: Number.isFinite(h) ? h : undefined,
      });
      setLoading(false);
      setErr(null);
    };

    const handleError = () => {
      setErr(unableToPlayVideo);
      setLoading(false);
    };

    player.on("loadedmetadata", handleLoadedMetadata);
    player.on("error", handleError);

    return () => {
      player.off("loadedmetadata", handleLoadedMetadata);
      player.off("error", handleError);
      flushBucket(activeBucketRef.current);
      player.dispose();
      playerRef.current = null;
      setPlayer(null);
    };
  }, [
    canPlay,
    flushBucket,
    normalizedExt,
    playerLanguage,
    src,
    unableToPlayVideo,
    videoJsLabels,
    watermarkRequired,
  ]);

  useEffect(() => {
    if (!player || !mediaAllowed) return undefined;
    player.src({
      src,
      type: normalizedExt === "webm" ? "video/webm" : "video/mp4",
    });
    return undefined;
  }, [mediaAllowed, normalizedExt, player, src]);

  // A mark that stops drawing stops the video too (V3 replaces the player).
  useEffect(() => {
    if (gate.state === "failed") player?.pause();
  }, [gate.state, player]);

  // Picture-in-picture, the device's own player and the bare <video> in
  // fullscreen would show the file without the mark: pause and leave them.
  useEffect(() => {
    const video = videoRef.current;
    if (!watermarkRequired || !player || !video) return undefined;
    return guardOnScreenWatermarkVideo({ document, video });
  }, [player, watermarkRequired]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player || !tracking?.trackMediaBucket) {
      return undefined;
    }

    const handleTimeUpdate = () => {
      const currentTime = player.currentTime() || 0;
      const bucket = currentBucket(currentTime);
      activeBucketRef.current = bucket;
      const previousBucket = bucket - MEDIA_SECTION_SECONDS;
      if (previousBucket >= 0 && !sentBuckets.current.has(previousBucket)) {
        flushBucket(previousBucket);
      }
    };

    // Waiting before play, or a pause, never counts as watching.
    const handlePlay = () => {
      bucketStartTs.current = Date.now();
    };

    const handlePause = () => {
      const currentTime = player.currentTime() || 0;
      flushBucket(currentBucket(currentTime));
    };

    const handleSeeking = () => {
      const currentTime = player.currentTime() || 0;
      flushBucket(currentBucket(currentTime));
    };

    const handleEnded = () => {
      const currentTime = player.currentTime() || 0;
      flushBucket(currentBucket(currentTime));
    };

    player.on("timeupdate", handleTimeUpdate);
    player.on("play", handlePlay);
    player.on("pause", handlePause);
    player.on("seeking", handleSeeking);
    player.on("ended", handleEnded);

    return () => {
      player.off("timeupdate", handleTimeUpdate);
      player.off("play", handlePlay);
      player.off("pause", handlePause);
      player.off("seeking", handleSeeking);
      player.off("ended", handleEnded);
    };
  }, [flushBucket, tracking]);

  if (!canPlay) {
    return (
      <UnsupportedWithDownload
        src={src}
        message={
          allowDownload
            ? playerMessages.videoInlineUnavailable(ext)
            : playerMessages.videoInlineUnsupported(ext)
        }
        className={className}
        tracking={tracking}
        allowDownload={allowDownload}
        previewFallback={previewFallback}
      />
    );
  }

  if (gate.state === "failed") {
    return <OnScreenWatermarkFailure className={className} />;
  }

  // The container is inline-playable but the browser could not DECODE this
  // particular file (e.g. an HEVC/H.265 recording from an iPhone, or another
  // codec the viewer's browser lacks). Rather than leave a broken player with
  // a cryptic error, offer the same download-to-view fallback.
  if (err) {
    return (
      <UnsupportedWithDownload
        src={src}
        message={
          allowDownload
            ? playerMessages.videoCodecUnsupportedDownload
            : playerMessages.videoCodecUnsupported
        }
        className={className}
        tracking={tracking}
        allowDownload={allowDownload}
        previewFallback={previewFallback}
      />
    );
  }

  return (
    <div className={cn("h-full w-full", className)}>
      <div className="flex h-full items-center justify-center bg-muted/25 p-3 md:p-5">
        <div className="dk-nocturne-surface relative w-full max-w-5xl overflow-hidden rounded-lg">
          <div
            className="absolute inset-x-0 top-0 z-10 h-px bg-primary/60"
            aria-hidden="true"
          />
          <div className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex size-8 shrink-0 items-center justify-center rounded border border-primary/25 bg-primary/8 text-primary">
                <FilmStrip className="h-4 w-4" aria-hidden />
              </div>
              <span
                className="truncate text-sm font-medium"
                title={displayName}
              >
                {displayName}
              </span>
            </div>
            <div className="font-mono text-xs text-muted-foreground">
              {meta.w && meta.h ? `${meta.w}×${meta.h}` : ""}
              {meta.duration ? ` • ${fmt(meta.duration)}` : ""}
            </div>
          </div>
          <div className="flex justify-center bg-black">
            {/* Box matches the video's real aspect ratio (from metadata),
                capped by max-height so a tall portrait clip fits the viewport
                instead of overflowing. `fill` + object-fit:contain letterbox
                any orientation with no cropping. */}
            <div
              className="w-full"
              style={{
                aspectRatio:
                  meta.w && meta.h ? `${meta.w} / ${meta.h}` : "16 / 9",
                maxHeight: "78vh",
              }}
            >
              {/* video.js adopts this element as player.el(): the overlay
                  inside it stays over the video in the player's fullscreen. */}
              <div data-vjs-player className="h-full w-full">
                <video
                  ref={videoRef}
                  className="video-js vjs-big-play-centered dk-video-player h-full w-full"
                  playsInline
                  disablePictureInPicture={watermarkRequired}
                  disableRemotePlayback={watermarkRequired}
                  x-webkit-airplay={watermarkRequired ? "deny" : undefined}
                />
                {gate.lines.length > 0 ? (
                  <OnScreenWatermark
                    lines={gate.lines}
                    onDrawn={gate.onDrawn}
                  />
                ) : null}
              </div>
            </div>
          </div>
          {loading && (
            <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
              <CircleNotch aria-hidden className="h-3.5 w-3.5 animate-spin" />{" "}
              {playerMessages.loadingVideo}
            </div>
          )}
          {err && (
            <div className="px-3 py-2 text-xs text-destructive">{err}</div>
          )}
        </div>
      </div>
    </div>
  );
};

export default VideoViewer;
