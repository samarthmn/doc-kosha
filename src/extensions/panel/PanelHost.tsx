"use client";

import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect } from "react";
import { lendRouter } from "./app";
import { arriveAt, followHistory, keepArrival } from "./navigation";

// It brings the add-on's screens along, so the layout does not wait for it.
const ExtensionPanelFrame = dynamic(() => import("./PanelFrame"), {
  ssr: false,
});

/**
 * Lives once in the signed-in layout, beside the page and outside of what is
 * built anew between sections. It lends the add-on's components the router,
 * follows the address, and draws the add-on's panel.
 */
export function ExtensionPanelHost() {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const search = useSearchParams()?.toString() ?? "";

  // Before the effects in which a new page says its place.
  useLayoutEffect(followHistory, []);
  useLayoutEffect(() => lendRouter(router), [router]);
  useLayoutEffect(() => arriveAt(pathname), [pathname]);
  useEffect(keepArrival, [pathname, search]);

  return <ExtensionPanelFrame />;
}
