"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  PublicViewerTrackingHandlers,
  TrackDocPageViewOptions,
} from "@/hooks/usePublicViewerTracking";
import { usePageActivity } from "@/hooks/usePageActivity";
import { analyticsDebugLog } from "@/lib/analytics/debug";
import { DWELL_REPORT_INTERVAL_MS } from "@/lib/analytics/reportedDuration";
import { useOptionalSidebarLayoutTransitionCoordinator } from "@/components/layouts/SidebarLayoutTransitionContext";
import { createSidebarAwareResizeCommitter } from "@/components/layouts/sidebarLayoutTransition";
import { usePublicMessages } from "@/modules/public-links/PublicMessagesContext";
import {
  OnScreenWatermark,
  OnScreenWatermarkFailure,
} from "@/components/documents/watermark/OnScreenWatermark";
import {
  useWatermarkGate,
  type OnScreenWatermarkTarget,
} from "@/components/documents/watermark/useWatermarkGate";

interface ImageViewerProps {
  src: string;
  scale: number;
  className?: string;
  tracking?: PublicViewerTrackingHandlers;
  /** A watermark link: the image shows only under its on-screen mark. */
  watermark?: OnScreenWatermarkTarget | null;
}

// Shorter dwell stays pending until it adds up (or the viewer closes).
const MIN_IMAGE_DWELL_REPORT_MS = 300;

const sendImageDwell = (
  trackImageDwell: PublicViewerTrackingHandlers["trackImageDwell"],
  dwellMs: number,
  options?: TrackDocPageViewOptions,
): void => {
  const promise = trackImageDwell(dwellMs, options);
  if (promise) {
    promise.catch((error: unknown) => {
      analyticsDebugLog("image dwell event failed", error);
    });
  }
};

const ImageViewer: React.FC<ImageViewerProps> = ({
  src,
  scale,
  className,
  tracking,
  watermark = null,
}) => {
  const { image: messages } = usePublicMessages().viewer;
  const gate = useWatermarkGate({
    required: Boolean(watermark),
    linkId: watermark?.linkId ?? "",
    documentId: watermark?.documentId ?? "",
    dataRoomId: watermark?.dataRoomId ?? null,
  });
  // Fail closed: the image gets its source only once the mark is on screen,
  // or when the link has no watermark.
  const mediaAllowed = gate.state === "ready" || gate.state === "not_required";
  const sidebarLayoutTransition =
    useOptionalSidebarLayoutTransitionCoordinator();
  /**
   * Image viewer with engagement tracking for zoom interactions
   *
   * Tracks three types of zoom engagement:
   * 1. Mouse wheel zoom (desktop) - velocity based on wheel delta
   * 2. Pinch-to-zoom (mobile) - velocity based on finger distance change rate
   * 3. Double-click/tap zoom - minimal velocity marker (value: 1)
   *
   * Engagement events include current zoom level (as depth %) and velocity
   * to understand user interaction intensity.
   */
  const imgRef = useRef<HTMLImageElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const totalDwellRef = useRef(0);
  const activeSegmentStartRef = useRef<number | null>(null);
  const { isActive: isPageActive, countedUntil } = usePageActivity();

  const commitActiveSegment = useCallback(() => {
    const startedAt = activeSegmentStartRef.current;
    if (startedAt === null) return;
    activeSegmentStartRef.current = null;
    // Time past the idle limit never counts, even when this runs late.
    const segmentMs = countedUntil(Date.now()) - startedAt;
    if (segmentMs > 0) {
      totalDwellRef.current += segmentMs;
    }
  }, [countedUntil]);

  const onLoad = useCallback((e: React.SyntheticEvent<HTMLImageElement>) => {
    const i = e.currentTarget;
    setNatural({ w: i.naturalWidth, h: i.naturalHeight });
    setStatus("loaded");
  }, []);

  useEffect(() => {
    setStatus("loading");
  }, [src]);

  useEffect(() => {
    const commitSize = (): void => {
      const el = containerRef.current;
      if (!el) return;
      const width = el.clientWidth;
      const height = el.clientHeight;
      setContainerSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    const resizeCommitter = createSidebarAwareResizeCommitter({
      coordinator: sidebarLayoutTransition,
      onCommit: commitSize,
    });
    resizeCommitter.requestCommit();
    const ro = new ResizeObserver(() => resizeCommitter.requestCommit());
    if (containerRef.current) ro.observe(containerRef.current);
    return () => {
      ro.disconnect();
      resizeCommitter.dispose();
    };
  }, [sidebarLayoutTransition]);

  useEffect(() => {
    if (!tracking?.trackImageDwell) return;
    if (isPageActive) {
      if (activeSegmentStartRef.current === null) {
        activeSegmentStartRef.current = Date.now();
      }
    } else {
      commitActiveSegment();
    }
    return () => {
      commitActiveSegment();
    };
  }, [commitActiveSegment, isPageActive, tracking]);

  useEffect(() => {
    if (!tracking?.trackImageDwell) return;
    return () => {
      commitActiveSegment();
      const dwell = totalDwellRef.current;
      totalDwellRef.current = 0;
      if (dwell > MIN_IMAGE_DWELL_REPORT_MS) {
        sendImageDwell(tracking.trackImageDwell, dwell);
      }
    };
  }, [commitActiveSegment, tracking]);

  // Report dwell as it builds up, like PDF pages, so no single report nears
  // the server's per-report cap, and flush it when the tab is hidden or closed.
  useEffect(() => {
    const trackImageDwell = tracking?.trackImageDwell;
    if (!trackImageDwell) return;
    const report = (options?: TrackDocPageViewOptions) => {
      const wasCounting = activeSegmentStartRef.current !== null;
      commitActiveSegment();
      if (wasCounting && document.visibilityState !== "hidden") {
        activeSegmentStartRef.current = Date.now();
      }
      const dwell = totalDwellRef.current;
      if (dwell <= MIN_IMAGE_DWELL_REPORT_MS) return;
      totalDwellRef.current = 0;
      sendImageDwell(trackImageDwell, dwell, options);
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        report({ preferBeacon: true });
      }
    };
    const handlePageHide = () => {
      report({ preferBeacon: true });
    };
    const interval = window.setInterval(() => {
      report();
    }, DWELL_REPORT_INTERVAL_MS);
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [commitActiveSegment, tracking]);

  // Compute base fit width at 100% (contain within viewport). Zoom applied via CSS transform to keep perfect centering.
  const { baseWidth, zoomFactor } = useMemo(() => {
    const s = Math.max(0.25, Math.min(scale, 3));
    if (natural && containerSize.width > 0 && containerSize.height > 0) {
      const fit = Math.min(
        containerSize.width / Math.max(1, natural.w),
        containerSize.height / Math.max(1, natural.h),
      );
      const width = Math.round(natural.w * fit);
      return { baseWidth: width, zoomFactor: s };
    }
    const fallbackBase = containerSize.width > 0 ? containerSize.width : 1200;
    return { baseWidth: fallbackBase, zoomFactor: s };
  }, [containerSize.height, containerSize.width, scale, natural]);

  if (gate.state === "failed") {
    return <OnScreenWatermarkFailure className={className} />;
  }

  if (status === "error") {
    return (
      <div className={cn("h-full w-full", className)}>
        <div className="flex h-full items-center justify-center bg-muted/25 p-3 md:p-5">
          <div
            role="alert"
            className="dk-nocturne-surface w-full max-w-xl rounded-lg p-6 text-center text-sm text-muted-foreground"
          >
            {messages.loadFailed}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("h-full w-full", className)}>
      <div className="flex h-full items-center justify-center bg-muted/25 p-3 md:p-5">
        <div
          ref={containerRef}
          className="inline-block w-full max-w-full overflow-hidden rounded-lg border border-border/70 bg-card p-2 [box-shadow:var(--dk-shadow-card)] md:p-3"
        >
          {/* The zoom wrapper: the overlay sits inside it, so the mark
              scales with the image at every zoom level. */}
          <div
            data-dk-image-zoom=""
            className="relative max-w-full will-change-transform"
            style={{
              width: `${baseWidth}px`,
              transform: `scale(${zoomFactor})`,
              transformOrigin: "center center",
            }}
          >
            {status === "loading" || !mediaAllowed ? (
              <Skeleton
                aria-label={messages.loading}
                className="h-[60vh] w-full rounded-md"
              />
            ) : null}
            {mediaAllowed ? (
              <img
                ref={imgRef}
                src={src}
                alt={messages.alt}
                onLoad={onLoad}
                onError={() => setStatus("error")}
                className={cn(
                  "block h-auto w-full select-none",
                  status === "loading" && "hidden",
                )}
              />
            ) : null}
            {gate.lines.length > 0 ? (
              <OnScreenWatermark lines={gate.lines} onDrawn={gate.onDrawn} />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ImageViewer;
