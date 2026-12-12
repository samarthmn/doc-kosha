"use client";

import React from "react";
import { ArrowClockwise, WarningCircle } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { SurfaceCard } from "@/components/ui/surface-card";
import { usePublicMessages } from "@/modules/public-links/PublicMessagesContext";

export type PublicRoomListFailureProps = {
  onRetry: () => void;
};

/**
 * V4: shown in place of a room whose files could not load in full, so the
 * viewer never sees a short or empty room.
 */
export const PublicRoomListFailure: React.FC<PublicRoomListFailureProps> = ({
  onRetry,
}) => {
  const { messages } = usePublicMessages();
  return (
    <div
      translate="no"
      data-ph-no-capture
      className="ph-no-capture notranslate flex min-h-screen w-full items-center justify-center bg-background px-4 py-8 sm:px-6"
    >
      <SurfaceCard className="relative w-full max-w-md overflow-hidden border-border/70 bg-card/85">
        <div
          aria-hidden="true"
          className="absolute inset-x-0 top-0 h-px bg-destructive/65"
        />
        <div
          role="alert"
          data-dk-room-list-failed=""
          className="flex flex-col items-center gap-4 px-5 py-8 text-center sm:px-7"
        >
          <div className="flex size-10 items-center justify-center rounded border border-destructive/25 bg-destructive/8 text-destructive">
            <WarningCircle className="h-5 w-5" aria-hidden="true" />
          </div>
          <h1 className="text-base leading-snug font-medium text-pretty">
            {messages.roomListFailed}
          </h1>
          <Button
            type="button"
            variant="outline"
            className="h-11 w-full sm:w-auto"
            onClick={onRetry}
          >
            <ArrowClockwise className="size-4" aria-hidden="true" />
            {messages.tryAgain}
          </Button>
        </div>
      </SurfaceCard>
    </div>
  );
};
