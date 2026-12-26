"use client";

import React, { useEffect, useRef, useState } from "react";
import { SpinnerGap } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { showError } from "@/lib/toast";
import { SUBSCRIPTION_PAYMENT_OVERDUE_MESSAGE } from "@/modules/billing/overduePayment";

interface OverduePaymentNoticeProps {
  workspaceId: string;
  /** Goes up each time a plan choice was refused; moves focus here. */
  focusRequest: number;
}

const PORTAL_ERROR =
  "Unable to open the billing portal right now. Please try again in a moment.";

/** Leads the owner to the open invoice and the card in the billing portal. */
export const OverduePaymentNotice: React.FC<OverduePaymentNoticeProps> = ({
  workspaceId,
  focusRequest,
}) => {
  const [isOpening, setIsOpening] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focusRequest > 0) buttonRef.current?.focus();
  }, [focusRequest]);

  const openBillingPortal = async (): Promise<void> => {
    if (isOpening) return;
    setIsOpening(true);
    try {
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId }),
      });
      const payload = (await res.json().catch(() => null)) as {
        url?: string;
        error?: string;
      } | null;
      if (res.ok && payload?.url) {
        window.location.href = payload.url;
        return;
      }
      showError(payload?.error ?? PORTAL_ERROR);
    } catch (err) {
      console.error("[plan-picker] failed to open the billing portal", err);
      showError(PORTAL_ERROR);
    }
    setIsOpening(false);
  };

  return (
    <div
      className="flex flex-col gap-3 rounded border border-destructive/30 bg-destructive/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      role="alert"
    >
      <div className="text-sm">
        <p className="font-medium text-destructive">Payment overdue</p>
        <p className="mt-1 text-muted-foreground">
          {SUBSCRIPTION_PAYMENT_OVERDUE_MESSAGE}
        </p>
      </div>
      <Button
        ref={buttonRef}
        variant="secondary"
        className="w-full shrink-0 sm:w-auto"
        disabled={isOpening}
        onClick={() => void openBillingPortal()}
      >
        {isOpening ? (
          <>
            <SpinnerGap className="h-4 w-4 animate-spin" aria-hidden="true" />
            Opening…
          </>
        ) : (
          "Pay open invoice"
        )}
      </Button>
    </div>
  );
};
