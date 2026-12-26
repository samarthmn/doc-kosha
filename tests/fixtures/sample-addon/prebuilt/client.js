"use client";
/* global fetch */
// Compiled by hand from ../src/client.tsx. Keep the two in step.
import { createElement as h, useState } from "react";
import { auditActions, viewerMessages } from "./messages.js";

const buttonClass =
  "border-border bg-card text-foreground hover:bg-muted focus-visible:ring-ring rounded-md border text-sm focus-visible:ring-2 focus-visible:outline-none";

const SampleHomeScreen = ({ workspaceId }) => {
  const [ping, setPing] = useState({ kind: "idle" });
  const runPing = async () => {
    setPing({ kind: "loading" });
    try {
      const response = await fetch("/api/x/sample/ping");
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json();
      setPing({ kind: "done", revision: body.revision });
    } catch {
      setPing({ kind: "error" });
    }
  };
  return h(
    "section",
    { className: "space-y-4", "data-testid": "sample-addon-home" },
    h(
      "h1",
      { className: "text-foreground text-2xl font-semibold" },
      "Sample add-on",
    ),
    h(
      "p",
      { className: "text-muted-foreground text-sm" },
      `This screen comes from the public sample add-on. Workspace: ${workspaceId ?? "unknown"}.`,
    ),
    h(
      "button",
      {
        type: "button",
        className: `${buttonClass} px-3 py-2 disabled:opacity-60`,
        onClick: runPing,
        disabled: ping.kind === "loading",
      },
      ping.kind === "loading" ? "Checking…" : "Check the sample route",
    ),
    h(
      "p",
      { className: "text-muted-foreground text-sm", role: "status" },
      ping.kind === "done" ? `Route answered (${ping.revision}).` : null,
      ping.kind === "error" ? "The route did not answer." : null,
    ),
  );
};

const SampleItemScreen = ({ params }) =>
  h(
    "section",
    { className: "space-y-2", "data-testid": "sample-addon-item" },
    h(
      "h1",
      { className: "text-foreground text-2xl font-semibold" },
      "Sample item",
    ),
    h(
      "p",
      { className: "text-muted-foreground text-sm" },
      `Item: ${params.itemId}`,
    ),
  );

const SampleAuditAction = ({ context }) => {
  const [shown, setShown] = useState(false);
  return h(
    "div",
    {
      className: "flex items-center gap-2",
      "data-testid": "sample-addon-slot",
    },
    h(
      "button",
      {
        type: "button",
        className: `${buttonClass} px-3 py-1.5`,
        "aria-expanded": shown,
        onClick: () => setShown((value) => !value),
      },
      "Sample action",
    ),
    shown
      ? h(
          "span",
          { className: "text-muted-foreground text-xs" },
          `Scope: ${context.scope.kind}`,
        )
      : null,
  );
};

const SampleSettingsTab = ({ context }) => {
  const [ping, setPing] = useState({ kind: "idle" });
  const runPing = async () => {
    setPing({ kind: "loading" });
    try {
      const response = await fetch("/api/v1/sample/ping");
      if (response.status === 404) {
        setPing({ kind: "not-served" });
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json();
      setPing({
        kind: "done",
        revision: body.revision,
        requestId: response.headers.get("x-request-id") ?? "none",
      });
    } catch {
      setPing({ kind: "error" });
    }
  };
  return h(
    "section",
    {
      className: "border-border bg-card space-y-4 rounded-lg border p-4 sm:p-6",
      "aria-labelledby": "sample-addon-settings-title",
      "data-testid": "sample-addon-settings-tab",
    },
    h(
      "h2",
      {
        id: "sample-addon-settings-title",
        className: "text-foreground text-lg font-semibold",
      },
      "Sample add-on",
    ),
    h(
      "p",
      { className: "text-muted-foreground text-sm" },
      `This tab comes from the public sample add-on. ${
        context.isOwner
          ? "You own this workspace."
          : "You are a member of this workspace."
      }`,
    ),
    h(
      "button",
      {
        type: "button",
        className: `${buttonClass} px-3 py-2 disabled:opacity-60`,
        onClick: runPing,
        disabled: ping.kind === "loading",
      },
      ping.kind === "loading" ? "Checking…" : "Check the API route",
    ),
    h(
      "p",
      { className: "text-muted-foreground text-sm", role: "status" },
      ping.kind === "done"
        ? `API route answered (${ping.revision}, request ${ping.requestId}).`
        : null,
      ping.kind === "not-served"
        ? "The API is not served (REST_API is off)."
        : null,
      ping.kind === "error" ? "The API route did not answer." : null,
    ),
  );
};

const SampleRoomsAction = ({ context }) =>
  h(
    "span",
    {
      className: "text-muted-foreground text-xs",
      "data-testid": "sample-addon-rooms-slot",
    },
    `Sample: ${context.canCreate ? "may create rooms" : "may not create rooms"}`,
  );

const SampleDocumentsAction = ({ context }) =>
  h(
    "button",
    {
      type: "button",
      className: `${buttonClass} px-3 py-1.5`,
      "data-testid": "sample-addon-documents-slot",
      onClick: context.refresh,
    },
    `Sample: ${context.selectedDocumentIds.length} chosen, ${context.uploadedDocumentIds.length} uploaded`,
  );

export const manifest = {
  id: "sample",
  apiVersion: 3,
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
    "settings.tabs": [
      { id: "sample", label: "Sample add-on", component: SampleSettingsTab },
    ],
    "data-rooms.actions": { component: SampleRoomsAction },
    "documents.list-actions": {
      component: SampleDocumentsAction,
      hiddenUntilEnabled: "rest_api",
    },
  },
};
