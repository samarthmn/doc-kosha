"use client";
/* global fetch */
// Compiled by hand from ../src/client.tsx. Keep the two in step.
import { createElement as h, Fragment, useEffect, useState } from "react";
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

// Version 4: a picture for the tab, the panel and the row buttons.
const SampleIcon = ({ className }) =>
  h(
    "svg",
    {
      viewBox: "0 0 16 16",
      fill: "currentColor",
      "aria-hidden": "true",
      className: className,
    },
    h("circle", { cx: "8", cy: "8", r: "6" }),
  );
const rowButtonClass =
  "inline-flex size-8 items-center justify-center rounded-md border border-border bg-card text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";
// Version 4: a control in each row. It opens the panel for this row.
const SampleRoomRowAction = ({ context: { item }, app }) =>
  h(
    "button",
    {
      type: "button",
      className: rowButtonClass,
      "aria-label": `Open the sample panel for ${item.name}`,
      "data-testid": "sample-addon-room-row",
      onClick: () => app.openPanel({ kind: item.kind, name: item.name }),
    },
    h(SampleIcon, { className: "size-4" }),
  );
const SampleDocumentRowAction = ({ context: { dataRoomId, item }, app }) =>
  h(
    "button",
    {
      type: "button",
      className: rowButtonClass,
      "aria-label": `Open the sample panel for ${item.name}`,
      "data-testid": "sample-addon-document-row",
      onClick: () =>
        app.openPanel({
          kind: item.kind,
          id: item.id,
          name: item.name,
          dataRoomId,
        }),
    },
    h(SampleIcon, { className: "size-4" }),
  );
// Version 4: the app's own review dialog, below "Redact Document".
const SampleRedactionAction = ({
  context: { canRedact, document, RedactionReviewDialog },
}) => {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  if (!canRedact) return null;
  return h(
    Fragment,
    null,
    h(
      "button",
      {
        type: "button",
        className:
          "rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        "data-testid": "sample-addon-redaction",
        onClick: () => {
          setAsked(false);
          setOpen(true);
        },
      },
      "Sample review",
    ),
    h(RedactionReviewDialog, {
      open: open,
      onOpenChange: setOpen,
      title: "Sample review",
      icon: SampleIcon,
      introduction: `The newest suggestions for ${document.name}.`,
      view: asked
        ? { kind: "review", requestKey: null }
        : {
            kind: "start",
            content: h(
              "button",
              {
                type: "button",
                className:
                  "rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                onClick: () => setAsked(true),
              },
              "Show them",
            ),
          },
    }),
  );
};
// A document that a row handed over in its request.
const readSource = (request) =>
  request?.kind === "document" &&
  typeof request.id === "string" &&
  typeof request.name === "string"
    ? {
        id: request.id,
        name: request.name,
        dataRoomId:
          typeof request.dataRoomId === "string" ? request.dataRoomId : null,
      }
    : null;
// Version 4: the panel. It says what the app tells it, keeps a note while the
// person moves around, and opens the documents it was opened for.
const SamplePanel = ({ place, filesChanged, request, dock, app }) => {
  const [note, setNote] = useState("");
  const [sources, setSources] = useState([]);
  useEffect(() => {
    const source = readSource(request);
    if (!source) return;
    setSources((known) =>
      known.some(({ id }) => id === source.id) ? known : [...known, source],
    );
  }, [request]);
  const roomId = place?.dataRoom?.id ?? null;
  // Nothing of one data room stays in another.
  const shown = sources.filter(({ dataRoomId }) => dataRoomId === roomId);
  const name = place
    ? (place.document ?? place.folder ?? place.dataRoom)?.name
    : null;
  return h(
    "div",
    {
      className: "flex min-h-full flex-col gap-4 p-5",
      "data-testid": "sample-addon-panel",
    },
    h(
      "div",
      { className: "flex items-center justify-between gap-2" },
      h(
        "h2",
        { className: "flex items-center gap-2 text-lg font-semibold" },
        h(SampleIcon, { className: "size-4" }),
        "Sample panel",
      ),
      h(
        "button",
        {
          type: "button",
          className:
            "rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          onClick: app.closePanel,
        },
        "Close",
      ),
    ),
    h(
      "dl",
      { className: "grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" },
      h("dt", { className: "text-muted-foreground" }, "Place"),
      h(
        "dd",
        { "data-testid": "sample-addon-panel-place" },
        place ? (name ?? "Library") : "No place",
      ),
      h("dt", { className: "text-muted-foreground" }, "Reached by"),
      h(
        "dd",
        { "data-testid": "sample-addon-panel-reached" },
        place?.reached ?? "none",
      ),
      h("dt", { className: "text-muted-foreground" }, "Asked for"),
      h(
        "dd",
        { "data-testid": "sample-addon-panel-request" },
        typeof request?.name === "string" ? request.name : "nothing",
      ),
      h("dt", { className: "text-muted-foreground" }, "Files changed"),
      h("dd", { "data-testid": "sample-addon-panel-files" }, filesChanged),
      h("dt", { className: "text-muted-foreground" }, "Stands"),
      h("dd", { "data-testid": "sample-addon-panel-dock" }, dock),
    ),
    h(
      "label",
      { className: "flex flex-col gap-1 text-sm" },
      "A note that stays",
      h("textarea", {
        className: "rounded-md border border-border bg-card p-2",
        value: note,
        onChange: (event) => setNote(event.target.value),
      }),
    ),
    h(
      "ul",
      { className: "space-y-2" },
      shown.map(({ id, name: title, dataRoomId }) =>
        h(
          "li",
          { key: id },
          h(
            "button",
            {
              type: "button",
              className:
                "w-full rounded-md border border-border bg-card px-3 py-2 text-left text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              "data-testid": "sample-addon-panel-source",
              onClick: () =>
                app.openDocument({
                  documentId: id,
                  dataRoomId,
                  pageNumber: 1,
                  marks: Promise.resolve([
                    {
                      pageIndex: 0,
                      area: { left: 10, top: 10, width: 30, height: 4 },
                    },
                  ]),
                }),
            },
            title,
            ", page 1",
          ),
        ),
      ),
    ),
    h(
      "button",
      {
        type: "button",
        className:
          "text-left text-sm underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        onClick: () => app.navigate("/x/sample"),
      },
      "Open the sample page",
    ),
  );
};

export const manifest = {
  id: "sample",
  apiVersion: 4,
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
      {
        id: "sample",
        label: "Sample add-on",
        component: SampleSettingsTab,
        icon: SampleIcon,
        aliases: ["sample-before"],
      },
    ],
    "data-rooms.actions": { component: SampleRoomsAction },
    "documents.list-actions": {
      component: SampleDocumentsAction,
      hiddenUntilEnabled: "rest_api",
    },
    "data-rooms.row-actions": { component: SampleRoomRowAction },
    "documents.row-actions": { component: SampleDocumentRowAction },
    "document.redaction-actions": { component: SampleRedactionAction },
  },
  panel: {
    id: "sample",
    label: "Sample panel",
    icon: SampleIcon,
    component: SamplePanel,
  },
};
