"use client";

import {
  EXTENSION_API_VERSION,
  type ClientExtensionManifest,
  type ExtensionScreenProps,
  type ExtensionSlotProps,
} from "@dockosha/extension-api";
import { useState } from "react";
import { viewerMessages } from "./messages";

// The sample add-on's client entry: two screens and one slot control.
// prebuilt/client.js is this file compiled by hand.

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

export const manifest = {
  id: "sample",
  apiVersion: EXTENSION_API_VERSION,
  revision: "sample-1",
  features: ["sample_feature"],
  viewerMessages,
  screens: [
    { id: "sample-home", component: SampleHomeScreen },
    { id: "sample-item", component: SampleItemScreen },
  ],
  slots: {
    "audit-log.actions": { component: SampleAuditAction },
  },
} satisfies ClientExtensionManifest;
