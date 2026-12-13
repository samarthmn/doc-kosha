"use client";

import * as Sentry from "@sentry/nextjs";
import React, { useEffect } from "react";
import { ArrowClockwise } from "@phosphor-icons/react";
import { requestChunkRecoveryReload } from "@/components/public/chunkRecoveryReload";
import { PublicGateShell } from "@/components/public/PublicGateShell";
import { Button } from "@/components/ui/button";
import { isSentryEnabled } from "@/lib/deployment";
import {
  PublicMessagesProvider,
  useLastPublicLanguage,
  usePublicMessages,
} from "@/modules/public-links/PublicMessagesContext";

const sentryEnabled = isSentryEnabled();

interface PublicRouteErrorScreenProps {
  error: Error & { digest?: string };
}

/**
 * Shared error boundary UI for the public recipient routes (/d, /r). Without
 * it, a client-side failure (most commonly a stale chunk after a deploy)
 * leaves recipients on a frozen loading screen with no way forward. A full
 * reload — not Next's reset() — is the reliable recovery for stale chunks
 * because reset() re-renders with the same broken module graph.
 */
const PublicRouteErrorScreen: React.FC<PublicRouteErrorScreenProps> = ({
  error,
}) => {
  // The viewer that failed has unmounted; keep speaking its language.
  const language = useLastPublicLanguage();

  useEffect(() => {
    // A failed chunk (most often a stale deploy) gets the watchdog's one
    // automatic reload; if that already happened, this screen stays.
    if (requestChunkRecoveryReload(error)) return;
    if (sentryEnabled) {
      Sentry.captureException(error);
    }
  }, [error]);

  return (
    <PublicMessagesProvider language={language}>
      <PublicRouteErrorContent />
    </PublicMessagesProvider>
  );
};

const PublicRouteErrorContent: React.FC = () => {
  const { routeError } = usePublicMessages().viewer;
  return (
    <PublicGateShell
      title={routeError.title}
      description={routeError.description}
    >
      <Button className="h-10 w-full" onClick={() => window.location.reload()}>
        <ArrowClockwise className="size-4" aria-hidden />
        {routeError.reload}
      </Button>
    </PublicGateShell>
  );
};

export { PublicRouteErrorScreen };
