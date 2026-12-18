"use client";

import React from "react";
import { Warning } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import type { PublicViewerTrackingHandlers } from "@/hooks/usePublicViewerTracking";
import type { PreviewFallback } from "@/lib/previewFailure";
import { usePublicMessages } from "@/modules/public-links/PublicMessagesContext";

interface UnsupportedProps {
  src: string;
  message: string;
  className?: string;
  allowDownload?: boolean;
  tracking?: PublicViewerTrackingHandlers;
  /**
   * Public viewers (DK-17): set from `previewFallbackFor`, it replaces
   * `message` with V1 or V2. With `contact_sender` nothing here mentions or
   * offers a download. The owner's viewer leaves it unset.
   */
  previewFallback?: PreviewFallback | null;
}

const UnsupportedWithDownload: React.FC<UnsupportedProps> = ({
  src,
  message,
  className,
  allowDownload = true,
  tracking,
  previewFallback = null,
}) => {
  const { viewer: viewerMessages, messages } = usePublicMessages();
  const trackDownload = () => {
    if (tracking?.trackDownload) {
      void tracking.trackDownload();
    }
  };

  if (previewFallback) {
    // A download offer the link does not allow falls back to V1.
    const fallback: PreviewFallback =
      previewFallback === "offer_download" && allowDownload
        ? "offer_download"
        : "contact_sender";
    return (
      <div
        role="alert"
        data-dk-preview-fallback={fallback}
        className={cn(
          "dk-nocturne-surface mx-auto flex max-w-xl flex-col items-center justify-center rounded-lg p-5 text-center sm:p-6",
          className,
        )}
      >
        <div className="mb-4 flex size-10 items-center justify-center rounded border border-destructive/25 bg-destructive/8 text-destructive">
          <Warning className="h-5 w-5" aria-hidden="true" />
        </div>
        <p className="max-w-md text-sm leading-relaxed text-pretty text-foreground">
          {fallback === "offer_download"
            ? messages.previewFailedCanDownload
            : messages.previewFailed}
        </p>
        {fallback === "offer_download" ? (
          <a
            href={src}
            download
            onClick={trackDownload}
            className={cn(buttonVariants({ variant: "outline" }), "mt-4")}
          >
            {messages.downloadFile}
          </a>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "dk-nocturne-surface mx-auto flex max-w-xl flex-col items-center justify-center rounded-lg p-6 text-center",
        className,
      )}
    >
      <p className="mb-4 max-w-md text-sm leading-relaxed text-muted-foreground">
        {message}
      </p>
      {allowDownload ? (
        <a
          href={src}
          download
          onClick={trackDownload}
          className={buttonVariants({ variant: "outline" })}
        >
          {viewerMessages.downloadFile}
        </a>
      ) : null}
    </div>
  );
};

export default UnsupportedWithDownload;
