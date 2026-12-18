"use client";

import React from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { Badge } from "@/components/ui/badge";
import type { ConversionFailureDescription } from "@/lib/conversionFailure";
import { cn } from "@/lib/utils";

/** O7: owner screens stay English. */
export const PREVIEW_FAILED_LABEL = "Preview failed";

type PreviewFailedMarkProps = {
  /** Referenced by the row's `aria-describedby`, so screen readers hear it. */
  id: string;
  failure: ConversionFailureDescription;
  className?: string;
};

/**
 * O7 in a file list: "Preview failed" as text (not colour alone), then the
 * reason and next step below it.
 */
export const PreviewFailedMark: React.FC<PreviewFailedMarkProps> = ({
  id,
  failure,
  className,
}) => (
  <div
    id={id}
    data-dk-preview-failed=""
    className={cn("mt-1.5 space-y-1 text-left", className)}
  >
    <Badge variant="destructive">
      <WarningCircle aria-hidden="true" />
      {PREVIEW_FAILED_LABEL}
    </Badge>
    <p className="text-xs leading-relaxed font-normal whitespace-normal text-muted-foreground">
      {failure.reason} {failure.nextStep}
    </p>
  </div>
);

type ConversionFailureNoticeProps = {
  failure: ConversionFailureDescription;
  className?: string;
};

/** O7 in the owner's viewer: "Preview failed", the reason, the next step. */
export const ConversionFailureNotice: React.FC<
  ConversionFailureNoticeProps
> = ({ failure, className }) => (
  <div
    role="status"
    data-dk-conversion-failure=""
    className={cn(
      "w-full max-w-xl rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-left text-sm",
      className,
    )}
  >
    <p className="flex items-center gap-2 font-medium text-destructive">
      <WarningCircle className="size-4 shrink-0" aria-hidden="true" />
      {PREVIEW_FAILED_LABEL}
    </p>
    <p className="mt-1.5 leading-relaxed text-foreground">{failure.reason}</p>
    <p className="mt-1 leading-relaxed text-muted-foreground">
      {failure.nextStep}
    </p>
  </div>
);
