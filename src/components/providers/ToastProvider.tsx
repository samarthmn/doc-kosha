"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ToastContainer, type Theme } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import { useGlobalStore } from "@/providers/globalStoreProvider";
import { dkToastTransition } from "@/lib/toast";
import { getPublicMessages } from "@/modules/public-links/i18n";
import { useDocumentPublicLanguage } from "@/modules/public-links/PublicMessagesContext";

const mapToToastifyTheme = (effective: "light" | "dark"): Theme => {
  return effective === "dark" ? "dark" : "light";
};

const ToastProvider: React.FC = () => {
  const theme = useGlobalStore((s) => s.theme);
  const [effective, setEffective] = useState<"light" | "dark">("dark");
  // Toasts also show on public viewers, so the close button follows
  // <html lang> like the cookie banner: English in the app, the link's
  // language on a public link. It is react-toastify's own button otherwise.
  const closeLabel = getPublicMessages(useDocumentPublicLanguage()).common
    .close;
  const renderCloseButton = useCallback(
    ({
      closeToast,
      theme: toastTheme,
    }: {
      closeToast: (event: React.MouseEvent<HTMLElement>) => void;
      theme: Theme;
    }) => (
      <button
        type="button"
        className={`Toastify__close-button Toastify__close-button--${toastTheme}`}
        aria-label={closeLabel}
        onClick={(event) => {
          event.stopPropagation();
          closeToast(event);
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 14 16">
          <path
            fillRule="evenodd"
            d="M7.71 8.23l3.75 3.75-1.48 1.48-3.75-3.75-3.75 3.75L1 11.98l3.75-3.75L1 4.48 2.48 3l3.75 3.75L9.98 3l1.48 1.48-3.75 3.75z"
          />
        </svg>
      </button>
    ),
    [closeLabel],
  );

  // Derive an actual light/dark value from our theme system (including "system").
  useEffect(() => {
    if (theme === "system") {
      const prefersDark = window.matchMedia(
        "(prefers-color-scheme: dark)",
      ).matches;
      setEffective(prefersDark ? "dark" : "light");
      return;
    }
    setEffective(theme === "dark" || theme === "midnight" ? "dark" : "light");
  }, [theme]);

  // Tailwind classes use CSS variables defined per theme; these will adapt automatically.
  const classNames = useMemo(
    () => ({
      toast:
        "bg-card text-card-foreground border border-border shadow-lg rounded-lg " +
        "[&_button.Toastify__close-button]:text-muted-foreground [&_button.Toastify__close-button:hover]:text-foreground",
      container: "!z-[1000]",
    }),
    [],
  );

  return (
    <ToastContainer
      position="bottom-right"
      autoClose={3000}
      transition={dkToastTransition}
      closeOnClick
      pauseOnHover
      newestOnTop
      draggable
      hideProgressBar={false}
      closeButton={renderCloseButton}
      theme={mapToToastifyTheme(effective)}
      toastClassName={() => classNames.toast}
      className={classNames.container}
    />
  );
};

export default ToastProvider;
