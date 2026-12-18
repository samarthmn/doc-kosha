import {
  EXTENSION_API_VERSION,
  type ExtensionViewerLanguage,
  type ServerExtensionManifest,
} from "@dockosha/extension-api";
import { viewerMessages } from "./messages";

// The sample add-on's server entry. Every extension point does something
// harmless and visible: a JSON answer, a log line or a short email to the
// signed-in member's own address. prebuilt/server.js is this file compiled
// by hand.

const ADDON_ID = "sample";
const REVISION = "sample-1";
const LANGUAGES: readonly ExtensionViewerLanguage[] = ["en", "fr", "es", "de"];

const isLanguage = (value: string): value is ExtensionViewerLanguage =>
  (LANGUAGES as readonly string[]).includes(value);

export const manifest = {
  id: ADDON_ID,
  apiVersion: EXTENSION_API_VERSION,
  revision: REVISION,
  features: ["sample_feature"],
  viewerMessages,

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
} satisfies ServerExtensionManifest;
