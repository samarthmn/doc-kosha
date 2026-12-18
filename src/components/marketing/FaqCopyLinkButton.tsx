"use client";

import { Check, Link as LinkIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { showError, showSuccess } from "@/lib/toast";

type FaqCopyLinkButtonProps = {
  id: string;
  question: string;
};

const FaqCopyLinkButton: React.FC<FaqCopyLinkButtonProps> = ({
  id,
  question,
}) => {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    const url = `${window.location.origin}${window.location.pathname}#${id}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // A missing clipboard (non-secure page) and a blocked write end the same way.
      showError("Couldn't copy the link. Your browser blocked it.");
      return;
    }
    showSuccess("Link copied");
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Button
      aria-label={`Copy link: ${question}`}
      className="size-11 text-muted-foreground transition-opacity focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100"
      data-faq-js-only
      onClick={copy}
      size="icon"
      type="button"
      variant="ghost"
    >
      {copied ? (
        <Check aria-hidden className="size-5" />
      ) : (
        <LinkIcon aria-hidden className="size-5" />
      )}
    </Button>
  );
};

export default FaqCopyLinkButton;
