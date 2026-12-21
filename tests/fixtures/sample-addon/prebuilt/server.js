/* global Response */
// Compiled by hand from ../src/server.ts. Keep the two in step.
import { viewerMessages } from "./messages.js";

const ADDON_ID = "sample";
const REVISION = "sample-1";
const LANGUAGES = ["en", "fr", "es", "de"];

export const manifest = {
  id: ADDON_ID,
  apiVersion: 1,
  revision: REVISION,
  features: ["sample_feature"],
  viewerMessages,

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
        if (!LANGUAGES.includes(language)) {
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

  screens: [
    { id: "sample-home", path: "sample", title: "Sample add-on" },
    { id: "sample-item", path: "sample/items/:itemId", title: "Sample item" },
  ],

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

  jobHandlers: {
    "sample.echo": {
      runStep: async ({ progress, payload }) => {
        const step =
          typeof progress === "object" &&
          progress !== null &&
          typeof progress.step === "number"
            ? progress.step
            : 0;
        if (step < 1) return { kind: "continue", progress: { step: step + 1 } };
        return { kind: "done", progress: { step: step + 1, payload } };
      },
    },
  },

  emails: {
    "sample.hello": {
      render: () => ({
        subject: "Hello from the sample add-on",
        html: "<p>This message comes from the DocKosha sample add-on.</p>",
        text: "This message comes from the DocKosha sample add-on.",
      }),
    },
  },
};
