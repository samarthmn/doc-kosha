"use client";

import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  getPublicMessages,
  type PublicMessages,
} from "@/modules/public-links/i18n";
import {
  DEFAULT_PUBLIC_LANGUAGE,
  normalizePublicLanguageTag,
  type PublicLanguage,
} from "@/modules/public-links/types";

type PublicMessagesValue = {
  language: PublicLanguage;
  messages: PublicMessages;
};

// Without a provider (the owner's in-app viewer) everything stays English.
const PublicMessagesContext = createContext<PublicMessagesValue>({
  language: DEFAULT_PUBLIC_LANGUAGE,
  messages: getPublicMessages(DEFAULT_PUBLIC_LANGUAGE),
});

// The language of the last public viewer shown in this tab. The /d and /r
// error screens render after the viewer has unmounted, so they read it here.
// Only the browser records it: on the server this module is shared by every
// request.
let lastPublicLanguage: PublicLanguage = DEFAULT_PUBLIC_LANGUAGE;

/**
 * Gives the viewer below it the link's messages and tells screen readers the
 * link's language: the wrapper carries `lang` (it is in the server HTML, so
 * the chunk recovery prompt can read it too) and so does `<html>` while the
 * provider is mounted.
 */
export const PublicMessagesProvider = ({
  language,
  children,
}: {
  language: PublicLanguage;
  children: React.ReactNode;
}) => {
  if (typeof window !== "undefined") lastPublicLanguage = language;

  const value = useMemo<PublicMessagesValue>(
    () => ({ language, messages: getPublicMessages(language) }),
    [language],
  );

  useEffect(() => {
    const root = document.documentElement;
    const previous = root.getAttribute("lang");
    root.setAttribute("lang", language);
    return () => {
      if (previous === null) root.removeAttribute("lang");
      else root.setAttribute("lang", previous);
    };
  }, [language]);

  return (
    <PublicMessagesContext.Provider value={value}>
      <div lang={language} data-dk-public-shell="">
        {children}
      </div>
    </PublicMessagesContext.Provider>
  );
};

/** The link's messages; English outside a `PublicMessagesProvider`. */
export const usePublicMessages = (): PublicMessages =>
  useContext(PublicMessagesContext).messages;

/** The link's language; `"en"` outside a `PublicMessagesProvider`. */
export const usePublicLanguage = (): PublicLanguage =>
  useContext(PublicMessagesContext).language;

const subscribeToNothing = () => () => {};

/** The language of the last public viewer in this tab, for error screens. */
export const useLastPublicLanguage = (): PublicLanguage =>
  useSyncExternalStore(
    subscribeToNothing,
    () => lastPublicLanguage,
    () => DEFAULT_PUBLIC_LANGUAGE,
  );

const subscribeToDocumentLanguage = (onChange: () => void) => {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["lang"],
  });
  return () => observer.disconnect();
};

/**
 * The page's `<html lang>` as a public language. Components outside the
 * viewer tree (the cookie banner in `MainLayout`) follow it.
 */
export const useDocumentPublicLanguage = (): PublicLanguage =>
  useSyncExternalStore(
    subscribeToDocumentLanguage,
    () => normalizePublicLanguageTag(document.documentElement.lang),
    () => DEFAULT_PUBLIC_LANGUAGE,
  );
