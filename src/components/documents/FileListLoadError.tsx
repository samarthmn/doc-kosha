"use client";

import React from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type FileListLoadErrorProps = {
  onRetry: () => void;
  className?: string;
};

/**
 * O6: shown in place of an owner's file or folder list that could not load
 * in full, so a partial list is never shown.
 */
export const FileListLoadError: React.FC<FileListLoadErrorProps> = ({
  onRetry,
  className,
}) => (
  <div
    role="alert"
    data-dk-file-list-load-error=""
    className={cn(
      "flex flex-col items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-8 text-center",
      className,
    )}
  >
    <WarningCircle className="h-6 w-6 text-destructive" aria-hidden="true" />
    <p className="text-sm font-medium">Some files couldn&apos;t load.</p>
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
