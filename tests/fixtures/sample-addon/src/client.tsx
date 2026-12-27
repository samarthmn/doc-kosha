"use client";

import {
  EXTENSION_API_VERSION,
  type ClientExtensionManifest,
  type ExtensionScreenProps,
  type ExtensionSlotProps,
} from "@dockosha/extension-api";
import { useState } from "react";
import { auditActions, viewerMessages } from "./messages";

// The sample add-on's client entry (extension API version 4): two screens,
// controls on the audit screen, the list of rooms and the lists of documents,
// and a settings tab. prebuilt/client.js is
// this file compiled by hand.

type PingState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "done"; revision: string }
  | { kind: "error" };

const SampleHomeScreen = ({ workspaceId }: ExtensionScreenProps) => {
  const [ping, setPing] = useState<PingState>({ kind: "idle" });
  const runPing = async () => {
    setPing({ kind: "loading" });
    try {
      const response = await fetch("/api/x/sample/ping");
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { revision: string };
      setPing({ kind: "done", revision: body.revision });
    } catch {
      setPing({ kind: "error" });
    }
  };
  return (
    <section className="space-y-4" data-testid="sample-addon-home">
      <h1 className="text-2xl font-semibold text-foreground">Sample add-on</h1>
      <p className="text-sm text-muted-foreground">
        This screen comes from the public sample add-on. Workspace:{" "}
        {workspaceId ?? "unknown"}.
      </p>
      <button
        type="button"
        className="rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60"
        onClick={runPing}
        disabled={ping.kind === "loading"}
      >
        {ping.kind === "loading" ? "Checking…" : "Check the sample route"}
      </button>
      <p className="text-sm text-muted-foreground" role="status">
        {ping.kind === "done" ? `Route answered (${ping.revision}).` : null}
        {ping.kind === "error" ? "The route did not answer." : null}
      </p>
    </section>
  );
};

const SampleItemScreen = ({ params }: ExtensionScreenProps) => (
  <section className="space-y-2" data-testid="sample-addon-item">
    <h1 className="text-2xl font-semibold text-foreground">Sample item</h1>
    <p className="text-sm text-muted-foreground">Item: {params.itemId}</p>
  </section>
);

const SampleAuditAction = ({
  context,
}: ExtensionSlotProps<"audit-log.actions">) => {
  const [shown, setShown] = useState(false);
  return (
    <div className="flex items-center gap-2" data-testid="sample-addon-slot">
      <button
        type="button"
        className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        aria-expanded={shown}
        onClick={() => setShown((value) => !value)}
      >
        Sample action
      </button>
      {shown ? (
        <span className="text-xs text-muted-foreground">
          Scope: {context.scope.kind}
        </span>
      ) : null}
    </div>
  );
};

type ApiPingState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "done"; revision: string; requestId: string }
  | { kind: "not-served" }
  | { kind: "error" };

// Version 2: a settings tab (`settings.tabs`). `isOwner` only changes the
// wording here; anything the tab calls checks the member's rights again.
const SampleSettingsTab = ({
  context,
}: ExtensionSlotProps<"settings.tabs">) => {
  const [ping, setPing] = useState<ApiPingState>({ kind: "idle" });
  const runPing = async () => {
    setPing({ kind: "loading" });
    try {
      const response = await fetch("/api/v1/sample/ping");
      if (response.status === 404) {
        setPing({ kind: "not-served" });
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { revision: string };
      setPing({
        kind: "done",
        revision: body.revision,
        requestId: response.headers.get("x-request-id") ?? "none",
      });
    } catch {
      setPing({ kind: "error" });
    }
  };
  return (
    <section
      className="space-y-4 rounded-lg border border-border bg-card p-4 sm:p-6"
      aria-labelledby="sample-addon-settings-title"
      data-testid="sample-addon-settings-tab"
    >
      <h2
        id="sample-addon-settings-title"
        className="text-lg font-semibold text-foreground"
      >
        Sample add-on
      </h2>
      <p className="text-sm text-muted-foreground">
        This tab comes from the public sample add-on.{" "}
        {context.isOwner
          ? "You own this workspace."
          : "You are a member of this workspace."}
      </p>
      <button
        type="button"
        className="rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60"
        onClick={runPing}
        disabled={ping.kind === "loading"}
      >
        {ping.kind === "loading" ? "Checking…" : "Check the API route"}
      </button>
      <p className="text-sm text-muted-foreground" role="status">
        {ping.kind === "done"
          ? `API route answered (${ping.revision}, request ${ping.requestId}).`
          : null}
        {ping.kind === "not-served"
          ? "The API is not served (REST_API is off)."
          : null}
        {ping.kind === "error" ? "The API route did not answer." : null}
      </p>
    </section>
  );
};

// Version 3: a control on the list of data rooms.
const SampleRoomsAction = ({
  context,
}: ExtensionSlotProps<"data-rooms.actions">) => (
  <span
    className="text-xs text-muted-foreground"
    data-testid="sample-addon-rooms-slot"
  >
    Sample: {context.canCreate ? "may create rooms" : "may not create rooms"}
  </span>
);

// Version 3: a control above a list of documents.
const SampleDocumentsAction = ({
  context,
}: ExtensionSlotProps<"documents.list-actions">) => (
  <button
    type="button"
    className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    data-testid="sample-addon-documents-slot"
    onClick={context.refresh}
  >
    Sample: {context.selectedDocumentIds.length} chosen,{" "}
    {context.uploadedDocumentIds.length} uploaded
  </button>
);

export const manifest = {
  id: "sample",
  apiVersion: EXTENSION_API_VERSION,
  revision: "sample-1",
  features: ["sample_feature", "rest_api"],
  viewerMessages,
  auditActions,
  screens: [
    { id: "sample-home", component: SampleHomeScreen },
    { id: "sample-item", component: SampleItemScreen },
  ],
  slots: {
    "audit-log.actions": { component: SampleAuditAction },
    // Shown as the settings tab `?tab=addon-sample`.
    "settings.tabs": [
      { id: "sample", label: "Sample add-on", component: SampleSettingsTab },
    ],
    "data-rooms.actions": { component: SampleRoomsAction },
    // Shown only while the REST API is switched on.
    "documents.list-actions": {
      component: SampleDocumentsAction,
      hiddenUntilEnabled: "rest_api",
    },
  },
} satisfies ClientExtensionManifest;
