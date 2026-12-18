"use client";

import { ArrowUp } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const BackToTopButton: React.FC = () => {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const update = () => setVisible(window.scrollY > window.innerHeight);
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  const goToTop = () => {
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    window.scrollTo({ top: 0, behavior: reduceMotion ? "instant" : "smooth" });
    document
      .querySelector<HTMLElement>("header a")
      ?.focus({ preventScroll: true });
  };

  return (
    <Button
      aria-label="Back to top"
      className={cn(
        "fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 z-40 size-11 rounded-full bg-background shadow-md transition-opacity duration-200 hover:bg-accent motion-reduce:transition-none motion-reduce:duration-0 lg:bottom-4 lg:left-4",
        !visible && "pointer-events-none invisible opacity-0",
      )}
      onClick={goToTop}
      size="icon"
      type="button"
      variant="outline"
    >
      <ArrowUp aria-hidden className="size-5" />
    </Button>
  );
};

export default BackToTopButton;
