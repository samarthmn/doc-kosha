"use client";

import {
  EXTENSION_API_VERSION,
  type ClientExtensionManifest,
  type ExtensionPanelProps,
  type ExtensionScreenProps,
  type ExtensionSlotProps,
} from "@dockosha/extension-api";
import { useEffect, useState } from "react";
import { auditActions, viewerMessages } from "./messages";

// The sample add-on's client entry (extension API version 4): two screens,
// controls on the audit screen, the list of rooms, the lists of documents and
// their rows, and a document's redaction, a settings tab, and a panel. prebuilt/client.js is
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

// Version 4: a picture for the tab, the panel and the row buttons.
const SampleIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 16 16"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <circle cx="8" cy="8" r="6" />
  </svg>
);

const rowButtonClass =
  "inline-flex size-8 items-center justify-center rounded-md border border-border bg-card text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

// Version 4: a control in each row. It opens the panel for this row.
const SampleRoomRowAction = ({
  context: { item },
  app,
}: ExtensionSlotProps<"data-rooms.row-actions">) => (
  <button
    type="button"
    className={rowButtonClass}
    aria-label={`Open the sample panel for ${item.name}`}
    data-testid="sample-addon-room-row"
    onClick={() => app.openPanel({ kind: item.kind, name: item.name })}
  >
    <SampleIcon className="size-4" />
  </button>
);

const SampleDocumentRowAction = ({
  context: { dataRoomId, item },
  app,
}: ExtensionSlotProps<"documents.row-actions">) => (
  <button
    type="button"
    className={rowButtonClass}
    aria-label={`Open the sample panel for ${item.name}`}
    data-testid="sample-addon-document-row"
    onClick={() =>
      app.openPanel({
        kind: item.kind,
        id: item.id,
        name: item.name,
        dataRoomId,
      })
    }
  >
    <SampleIcon className="size-4" />
  </button>
);

// Version 4: the app's own review dialog, below "Redact Document".
const SampleRedactionAction = ({
  context: { canRedact, document, RedactionReviewDialog },
}: ExtensionSlotProps<"document.redaction-actions">) => {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  if (!canRedact) return null;
  return (
    <>
      <button
        type="button"
        className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        data-testid="sample-addon-redaction"
        onClick={() => {
          setAsked(false);
          setOpen(true);
        }}
      >
        Sample review
      </button>
      <RedactionReviewDialog
        open={open}
        onOpenChange={setOpen}
        title="Sample review"
        icon={SampleIcon}
        introduction={`The newest suggestions for ${document.name}.`}
        view={
          asked
            ? { kind: "review", requestKey: null }
            : {
                kind: "start",
                content: (
                  <button
                    type="button"
                    className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    onClick={() => setAsked(true)}
                  >
                    Show them
                  </button>
                ),
              }
        }
      />
    </>
  );
};

type SampleSource = { id: string; name: string; dataRoomId: string | null };

// A document that a row handed over in its request.
const readSource = (
  request: ExtensionPanelProps["request"],
): SampleSource | null =>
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
const SamplePanel = ({
  place,
  filesChanged,
  request,
  dock,
  app,
}: ExtensionPanelProps) => {
  const [note, setNote] = useState("");
  const [sources, setSources] = useState<readonly SampleSource[]>([]);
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
  return (
    <div
      className="flex min-h-full flex-col gap-4 p-5"
      data-testid="sample-addon-panel"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <SampleIcon className="size-4" />
          Sample panel
        </h2>
        <button
          type="button"
          className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={app.closePanel}
        >
          Close
        </button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Place</dt>
        <dd data-testid="sample-addon-panel-place">
          {place ? (name ?? "Library") : "No place"}
        </dd>
        <dt className="text-muted-foreground">Reached by</dt>
        <dd data-testid="sample-addon-panel-reached">
          {place?.reached ?? "none"}
        </dd>
        <dt className="text-muted-foreground">Asked for</dt>
        <dd data-testid="sample-addon-panel-request">
          {typeof request?.name === "string" ? request.name : "nothing"}
        </dd>
        <dt className="text-muted-foreground">Files changed</dt>
        <dd data-testid="sample-addon-panel-files">{filesChanged}</dd>
        <dt className="text-muted-foreground">Stands</dt>
        <dd data-testid="sample-addon-panel-dock">{dock}</dd>
      </dl>
      <label className="flex flex-col gap-1 text-sm">
        A note that stays
        <textarea
          className="rounded-md border border-border bg-card p-2"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </label>
      <ul className="space-y-2">
        {shown.map(({ id, name: title, dataRoomId }) => (
          <li key={id}>
            <button
              type="button"
              className="w-full rounded-md border border-border bg-card px-3 py-2 text-left text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              data-testid="sample-addon-panel-source"
              onClick={() =>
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
                })
              }
            >
              {title}, page 1
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="text-left text-sm underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => app.navigate("/x/sample")}
      >
        Open the sample page
      </button>
    </div>
  );
};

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
      {
        id: "sample",
        label: "Sample add-on",
        component: SampleSettingsTab,
        icon: SampleIcon,
        // `?tab=addon-sample-before` opens it, too.
        aliases: ["sample-before"],
      },
    ],
    "data-rooms.actions": { component: SampleRoomsAction },
    // Shown only while the REST API is switched on.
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
} satisfies ClientExtensionManifest;
