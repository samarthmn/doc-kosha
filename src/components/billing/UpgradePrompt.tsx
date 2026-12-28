"use client";

import { useId } from "react";
import Link from "next/link";
import { Info, Sparkle } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PaidFeature } from "@/modules/billing/features";

// Every word of the upgrade prompt lives here, so a wording change is a text
// change in this one place. The audit export text is the owner's approved
// wording (Sprint 3, decision 1); use it exactly.

type UpgradePromptFeatureText = {
  /** Shown to an owner whose plan does not include the feature. */
  title: string;
  /** The reason and where the feature is available. */
  body: string;
  /** Shown to anyone who is not the workspace owner. No upgrade action. */
  nonOwner: string;
};

export const UPGRADE_PROMPT_TEXT: Readonly<
  Record<PaidFeature, UpgradePromptFeatureText>
> = {
  audit_export: {
    title: "Export your audit log",
    body: "Download a copy of your workspace activity for reporting and record keeping. Available on Essential, Plus and Max, including the Essential free trial.",
    nonOwner:
      "Only the workspace owner can export audit logs or manage the subscription.",
  },
  // Pre-AI paid-only features: a trial does not include them.
  rest_api: {
    title: "Automate your workspace with the REST API",
    body: "Use API keys to manage rooms, files, links and analytics from your own tools. Available on paid Essential, Plus and Max subscriptions. Not included in the free trial.",
    nonOwner:
      "Only the workspace owner can set up API access or manage the subscription.",
  },
  mcp_access: {
    title: "Connect AI assistants with MCP",
    body: "Let approved assistants work with your workspace through MCP. Available on paid Essential, Plus and Max subscriptions. Not included in the free trial.",
    nonOwner:
      "Connected assistants need a paid plan. Only the workspace owner can manage the subscription.",
  },
  ai_processing: {
    title: "Process documents with AI",
    body: "Use DocKosha AI in your workspace. Available on paid Essential, Plus and Max subscriptions. Not included in the free trial.",
    nonOwner:
      "Only the workspace owner can turn on DocKosha AI or manage the subscription.",
  },
};

export const UPGRADE_PROMPT_ACTIONS = {
  seePlans: "See plans",
  notNow: "Not now",
} as const;

/** Opens the plan picker in subscription settings (owners only). */
export const UPGRADE_PLANS_HREF = "/settings?tab=subscription&planPicker=1";

type UpgradePromptProps = {
  feature: PaidFeature;
  /**
   * `owner`: the owner's plan lacks the feature, so show the reason, the way
   * to the plans and a dismiss button. `member`: only the owner can act, so
   * show the owner-only note and no upgrade action.
   */
  audience: "owner" | "member";
  /** Called by "Not now" (owner audience only). */
  onDismiss?: () => void;
  className?: string;
};

export function UpgradePrompt({
  feature,
  audience,
  onDismiss,
  className,
}: UpgradePromptProps) {
  const titleId = useId();
  const text = UPGRADE_PROMPT_TEXT[feature];

  if (audience === "member") {
    return (
      <div
        role="note"
        className={cn(
          "flex min-w-0 items-start gap-2.5 rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground",
          className,
        )}
      >
        <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p className="min-w-0 leading-relaxed break-words">{text.nonOwner}</p>
      </div>
    );
  }

  return (
    <section
      aria-labelledby={titleId}
      className={cn(
        "min-w-0 rounded-lg border border-primary/25 bg-primary/[0.035] p-4",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-primary/20 bg-primary/5 text-primary">
          <Sparkle className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-1">
          <p
            id={titleId}
            className="text-sm font-semibold break-words text-foreground"
          >
            {text.title}
          </p>
          <p className="text-sm leading-relaxed break-words text-muted-foreground">
            {text.body}
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          type="button"
          variant="ghost"
          className="w-full sm:w-auto"
          onClick={onDismiss}
        >
          {UPGRADE_PROMPT_ACTIONS.notNow}
        </Button>
        <Button asChild className="w-full sm:w-auto">
          <Link href={UPGRADE_PLANS_HREF}>
            {UPGRADE_PROMPT_ACTIONS.seePlans}
          </Link>
        </Button>
      </div>
    </section>
  );
}
