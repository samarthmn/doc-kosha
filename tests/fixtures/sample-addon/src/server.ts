import {
  EXTENSION_API_VERSION,
  type ExtensionBillingEventHandler,
  type ExtensionViewerLanguage,
  type ServerExtensionManifest,
} from "@dockosha/extension-api";
import { auditActions, viewerMessages } from "./messages";

// The sample add-on's server entry (extension API version 4). Every
// extension point does something harmless and visible: a JSON answer, a log
// line or a short email to the signed-in member's own address.
// prebuilt/server.js is this file compiled by hand.

const ADDON_ID = "sample";
const REVISION = "sample-1";
const LANGUAGES: readonly ExtensionViewerLanguage[] = ["en", "fr", "es", "de"];

const isLanguage = (value: string): value is ExtensionViewerLanguage =>
  (LANGUAGES as readonly string[]).includes(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Every /api/v1 answer carries a request id and the REST API version.
const apiV1Headers = (): Record<string, string> => ({
  "X-Request-Id": crypto.randomUUID(),
  "X-DocKosha-Api-Version": "1",
});

// The sample owns only the checkouts it started itself: Core writes the
// add-on's id into the checkout's metadata as `dockosha_addon_id`.
const ownsBillingEvent = (object: Readonly<Record<string, unknown>>) => {
  const metadata = object.metadata;
  return isRecord(metadata) && metadata.dockosha_addon_id === ADDON_ID;
};

// Logs the event and does nothing else, so it is safe to repeat. Events
// another add-on (or Core) started are logged as ignored. It never throws:
// a throw would make Core answer 500 and the provider send the event again.
const onCheckoutCompleted: ExtensionBillingEventHandler = (event, { host }) => {
  if (!ownsBillingEvent(event.object)) {
    host.log.info("billing event ignored", {
      eventId: event.id,
      type: event.type,
    });
    return;
  }
  host.log.info("billing event received", {
    eventId: event.id,
    type: event.type,
    workspaceId: event.workspaceId,
  });
};

export const manifest = {
  id: ADDON_ID,
  apiVersion: EXTENSION_API_VERSION,
  revision: REVISION,
  // `rest_api` makes the app serve /api/v1 (while REST_API is on).
  features: ["sample_feature", "rest_api"],
  viewerMessages,
  auditActions,

  // 1. Routes under /api/x/
  routes: [
    {
      method: "GET",
      path: "sample/ping",
      handler: () =>
        Response.json({ ok: true, addon: ADDON_ID, revision: REVISION }),
    },
    {
      method: "GET",
      path: "sample/me",
      handler: async (_request, { host }) => {
        const user = await host.getSignedInUser();
        if (!user) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        return Response.json({ userId: user.id });
      },
    },
    {
      method: "GET",
      path: "sample/viewer-text/:language",
      handler: (_request, { params, host }) => {
        const language = params.language ?? "";
        if (!isLanguage(language)) {
          return Response.json({ error: "Unknown language" }, { status: 400 });
        }
        return Response.json({
          language,
          messages: host.getViewerMessages(language),
        });
      },
    },
    {
      method: "POST",
      path: "sample/email",
      handler: async (request, { host }) => {
        if (
          !request.headers.get("content-type")?.includes("application/json")
        ) {
          return Response.json({ error: "Send JSON" }, { status: 415 });
        }
        const user = await host.getSignedInUser();
        if (!user?.email) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        await host.sendEmail({ to: user.email, emailId: "sample.hello" });
        return Response.json({ sent: true });
      },
    },
    // Version 3: an audit entry about the workspace, named by `auditActions`.
    {
      method: "POST",
      path: "sample/workspaces/:workspaceId/audit",
      handler: async (_request, { params, host }) => {
        const workspaceId = params.workspaceId ?? "";
        const user = await host.getSignedInUser();
        if (!user) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        if (!(await host.isSignedInWorkspaceOwner(workspaceId))) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        const recorded = await host.audit.recordForWorkspace({
          workspaceId,
          actor: { type: "member", userId: user.id },
          eventType: "sample_checked",
          resourceType: "sample_checks",
          resourceName: "Sample check",
        });
        return recorded.ok
          ? Response.json({ recorded: true })
          : Response.json(
              { error: recorded.message },
              { status: recorded.status },
            );
      },
    },
    // Version 2: a route under /api/v1 (the public REST API). It answers
    // anyone: a real API route checks the caller's key and
    // `host.features.access(workspaceId, "rest_api")` on every request.
    {
      method: "GET",
      prefix: "v1",
      path: "sample/ping",
      handler: () =>
        Response.json(
          { ok: true, addon: ADDON_ID, revision: REVISION, api_version: 1 },
          { headers: apiV1Headers() },
        ),
    },
  ],

  // 2. Screens under /x/ (components in the client entry)
  screens: [
    { id: "sample-home", path: "sample", title: "Sample add-on" },
    { id: "sample-item", path: "sample/items/:itemId", title: "Sample item" },
  ],

  // 4. Server hooks
  serverHooks: {
    "dataRoom.created": ({ workspaceId, dataRoomId }, { host }) => {
      host.log.info("dataRoom.created", { workspaceId, dataRoomId });
    },
    "document.uploadFinished": ({ workspaceId, documentId }, { host }) => {
      host.log.info("document.uploadFinished", { workspaceId, documentId });
    },
    "job.dead": ({ jobId, type, lastErrorCode }, { host }) => {
      host.log.info("job.dead", { jobId, type, lastErrorCode });
    },
    // Version 3. The app repeats it until it succeeds; a log line may repeat.
    "workspace.deleted": ({ workspaceId }, { host }) => {
      host.log.info("workspace.deleted", { workspaceId });
    },
  },

  // 5. Job handlers: two steps, then done
  jobHandlers: {
    "sample.echo": {
      runStep: async ({ progress, payload }) => {
        const step =
          typeof progress === "object" &&
          progress !== null &&
          "step" in progress &&
          typeof progress.step === "number"
            ? progress.step
            : 0;
        if (step < 1) return { kind: "continue", progress: { step: step + 1 } };
        return { kind: "done", progress: { step: step + 1, payload } };
      },
    },
  },

  // 6. Emails
  emails: {
    "sample.hello": {
      render: () => ({
        subject: "Hello from the sample add-on",
        html: "<p>This message comes from the DocKosha sample add-on.</p>",
        text: "This message comes from the DocKosha sample add-on.",
      }),
    },
  },

  // 8. Billing event handlers (version 2), run after Core's own work
  billingEventHandlers: {
    "checkout.session.completed": onCheckoutCompleted,
  },

  // 9. Public documents under /.well-known/ (version 3)
  wellKnown: {
    "dockosha-sample": () =>
      Response.json({ addon: ADDON_ID, revision: REVISION }),
  },
} satisfies ServerExtensionManifest;
