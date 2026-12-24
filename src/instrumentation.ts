import * as Sentry from "@sentry/nextjs";
import { isSentryEnabled } from "@/lib/deployment";
import { getServerActionFailureTags } from "@/lib/sentryErrorClassification";

const sentryEnabled = isSentryEnabled();

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (sentryEnabled) {
      await import("../sentry.server.config");
    }

    const [{ startLocalLifecycleEmailProcessor }, { lifecycleModuleHandlers }] =
      await Promise.all([
        import("@/modules/lifecycle-email/server"),
        import("@/app/api/internal/lifecycle/handlers"),
      ]);

    // The two local timers start here and nowhere else. A timer started while a
    // page renders keeps that render's fetch memory for good, so every repeated
    // database read answers the first copy.
    startLocalLifecycleEmailProcessor(lifecycleModuleHandlers);

    // The build drops this branch (and the add-on graph behind it) elsewhere.
    if (process.env.NEXT_PUBLIC_APP_ENV === "local") {
      const { startLocalJobTicker } = await import("@/server/jobs/localTicker");
      startLocalJobTicker(async () => {
        const { installJobExtensionBridge } =
          await import("@/extensions/jobBridge");
        installJobExtensionBridge();
      });
    }
  }

  if (process.env.NEXT_RUNTIME === "edge" && sentryEnabled) {
    await import("../sentry.edge.config");
  }
}

export const onRequestError: typeof Sentry.captureRequestError = (...args) => {
  if (!sentryEnabled) return;
  const tags = getServerActionFailureTags(
    args[0],
    args[1],
    process.env.NEXT_DEPLOYMENT_ID,
  );
  return Sentry.withScope((scope) => {
    if (tags) scope.setTags(tags);
    return Sentry.captureRequestError(...args);
  });
};
