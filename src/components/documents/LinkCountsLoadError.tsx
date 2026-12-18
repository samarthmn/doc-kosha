"use client";

import React from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type LinkCountsLoadErrorProps = {
  onRetry: () => void;
  className?: string;
};

/**
 * Shown above the owner's file list, in place of the files' link counts,
 * when the counts could not load in full, so empty or low counts are never
 * shown.
 */
export const LinkCountsLoadError: React.FC<LinkCountsLoadErrorProps> = ({
  onRetry,
  className,
}) => (
  <div
    role="alert"
    data-dk-link-counts-load-error=""
    className={cn(
      "mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3",
      className,
    )}
  >
    <p className="flex items-center gap-2 text-sm font-medium">
      <WarningCircle
        className="h-5 w-5 shrink-0 text-destructive"
        aria-hidden="true"
      />
      Link counts couldn&apos;t load.
    </p>
    <Button
      type="button"
      variant="outline"
      className="h-11 sm:h-9"
      onClick={onRetry}
    >
      Try again
    </Button>
  </div>
);
