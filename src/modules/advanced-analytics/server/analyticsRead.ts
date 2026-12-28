import "server-only";

import { createHash } from "node:crypto";
import type {
  ExtensionAnalyticsAnswer,
  ExtensionAnalyticsPage,
  ExtensionAnalyticsPeriod,
  ExtensionAnalyticsService,
  ExtensionAnalyticsVisitor,
  ExtensionDocumentAnalytics,
  ExtensionDocumentAnalyticsInput,
  ExtensionRoomAnalytics,
  ServicePage,
  ServicePageRequest,
} from "@dockosha/extension-api";
import { z } from "zod";
import { fetchAllRows, IncompleteListError } from "@/lib/pagedQuery";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  parseServiceCaller,
  readCallerPermission,
  serviceFailure,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  serviceServerError,
  type ServiceCaller,
  type ServiceFailure,
  type ServiceResult,
} from "@/server/serviceCaller";

// Read analytics for an explicit caller (Pre-AI, item 12): room, document,
// visitors, pages and downloads, five of the `services.analytics` operations of
// `@dockosha/extension-api`. The sixth, visits by day, is in `visits.ts` and
// shares the input checks, access checks and period rules below.
//
// Every number comes from the same `get_*_v2` SQL functions the app's
// analytics screens call (MergedDocumentAnalyticsPanel, the room list's
// useDataRoomMetrics, DataRoomAnalyticsClient). There are no reads of the analytics tables here. Those
// functions check the signed-in person's access, which the service role always
// passes, so each operation first checks the caller's user with item 1's
// helpers (`user_can_access_data_room`, `user_can_access_workspace_documents`)
// through `readCallerPermission`. A room or document the user may not read
// answers 404, the same as a missing one.
//
// Filtering is the app's, because it happens when events are recorded and in
// those SQL functions: bots never reach `record_public_analytics_event_v2`
// (`/api/public/events`), each reported duration is clamped there, and an
// email is stored only when the link collects it for analytics and the viewer
// verified it. The visitor functions return identified rows only. As on the
// app's screen, visitors are read only for links that collect email for
// analytics; anonymous and withheld viewers never appear, and no answer has an
// IP address (none is stored).
//
// Every answer carries `dataAvailable`. A period wholly outside the 365 days
// of retention, or a scope with no recorded activity, answers
// `dataAvailable: false` with `data: null`, never zeros.

/** Days of analytics kept: `prune_public_analytics_v2(365)` and the filter bar. */
export const ANALYTICS_RETENTION_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;
const VISITOR_PAGE_DEFAULT = 50;
const VISITOR_PAGE_MAX = 200;
/** Most visitor rows (visitor x link x version) one document may have. */
const VISITOR_ROWS_MAX = 100_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIEWER_KEY_PATTERN = /^vw_[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export const uuidSchema = z
  .string()
  .regex(UUID_PATTERN, "Expected a uuid")
  .transform((value) => value.toLowerCase());

const instantSchema = z.string().datetime({ offset: true });

export const periodShape = {
  from: instantSchema.nullish(),
  to: instantSchema.nullish(),
};

export const periodIsOrdered = (period: {
  from?: string | null;
  to?: string | null;
}): boolean =>
  !period.from ||
  !period.to ||
  new Date(period.from).getTime() < new Date(period.to).getTime();

export const PERIOD_ORDER_ISSUE = {
  message: "`from` must be earlier than `to`",
  path: ["from"],
};

const roomInputSchema = z
  .object({ dataRoomId: uuidSchema, ...periodShape })
  .strict()
  .refine(periodIsOrdered, PERIOD_ORDER_ISSUE);

const documentShape = {
  documentId: uuidSchema,
  linkId: uuidSchema.nullish(),
  versions: z.enum(["current", "all"]).nullish(),
  ...periodShape,
};

const documentInputSchema = z
  .object(documentShape)
  .strict()
  .refine(periodIsOrdered, PERIOD_ORDER_ISSUE);

const visitorsInputSchema = z
  .object({
    ...documentShape,
    limit: z.number().int().min(1).max(VISITOR_PAGE_MAX).optional(),
    cursor: z.string().min(1).max(512).nullish(),
  })
  .strict()
  .refine(periodIsOrdered, PERIOD_ORDER_ISSUE);

type DocumentInput = z.output<typeof documentInputSchema>;

const inputFailure = (error: z.ZodError): ServiceFailure<"INVALID_INPUT"> => {
  const issue = error.issues[0];
  const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return serviceInvalidInput(
    issue ? `${where}${issue.message}` : "Invalid input",
  );
};

// ---------------------------------------------------------------------------
// Period
// ---------------------------------------------------------------------------

type AnswerPeriod = ExtensionAnalyticsAnswer<unknown>["period"];

type ResolvedPeriod =
  | {
      inRetention: true;
      /** Passed to the SQL functions; each counts from this UTC day... */
      fromTs: string;
      /** ...through this UTC day, both inclusive. */
      toTs: string;
      answer: AnswerPeriod;
    }
  | { inRetention: false; answer: AnswerPeriod };

const startOfUtcDay = (instant: number): number =>
  Math.floor(instant / DAY_MS) * DAY_MS;

/**
 * The whole UTC days a period covers inside retention. `to` is exclusive, so
 * a `to` at midnight leaves that day out. An omitted `from` starts at the
 * first retained day; an omitted `to` runs through today. The answer's
 * period reports those days (`to` stays null when it was omitted).
 */
export const resolveAnalyticsPeriod = (
  period: ExtensionAnalyticsPeriod,
  now: Date = new Date(),
): ResolvedPeriod => {
  const today = startOfUtcDay(now.getTime());
  const firstRetainedDay = today - ANALYTICS_RETENTION_DAYS * DAY_MS;
  const fromInstant = period.from ? new Date(period.from).getTime() : null;
  const toInstant = period.to ? new Date(period.to).getTime() : null;

  const firstDay = Math.max(
    fromInstant === null ? firstRetainedDay : startOfUtcDay(fromInstant),
    firstRetainedDay,
  );
  const lastDay = Math.min(
    toInstant === null ? today : startOfUtcDay(toInstant - 1),
    today,
  );

  if (lastDay < firstDay) {
    return {
      inRetention: false,
      answer: { from: period.from ?? null, to: period.to ?? null },
    };
  }
  return {
    inRetention: true,
    fromTs: new Date(firstDay).toISOString(),
    toTs: new Date(lastDay).toISOString(),
    answer: {
      from: new Date(firstDay).toISOString(),
      to: toInstant === null ? null : new Date(lastDay + DAY_MS).toISOString(),
    },
  };
};

export const noData = <Data>(
  period: AnswerPeriod,
): ExtensionAnalyticsAnswer<Data> => ({
  dataAvailable: false,
  period,
  data: null,
});

export const withData = <Data>(
  period: AnswerPeriod,
  data: Data,
): ExtensionAnalyticsAnswer<Data> => ({ dataAvailable: true, period, data });

// ---------------------------------------------------------------------------
// Shared reads
// ---------------------------------------------------------------------------

export type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

export type AnalyticsPayload<Data> = {
  analytics: ExtensionAnalyticsAnswer<Data>;
};

export const toCount = (value: unknown): number => {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
};

const toInstant = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

const laterInstant = (a: string | null, b: string | null): string | null => {
  if (!a) return b;
  if (!b) return a;
  return new Date(b).getTime() > new Date(a).getTime() ? b : a;
};

/** Thrown inside an operation for an unexpected database error. */
export class AnalyticsReadError extends Error {
  constructor(context: string, options?: { cause?: unknown }) {
    super(`Analytics read failed: ${context}`, options);
    this.name = "AnalyticsReadError";
  }
}

const failureFromError = (
  operation: string,
  error: unknown,
): ServiceFailure => {
  console.error("[analytics-read] read failed", { operation, error });
  if (error instanceof IncompleteListError) {
    return error.reason === "too_many_rows"
      ? serviceFailure(
          500,
          "LIST_INCOMPLETE",
          "These analytics have more rows than can be read at once.",
        )
      : serviceFailure(
          503,
          "LIST_INCOMPLETE",
          "These analytics could not be read in full. Try again.",
        );
  }
  return serviceServerError("Analytics could not be read.");
};

type ScopeLink = { id: string; collectsEmail: boolean };

type DocumentScope = {
  workspaceId: string;
  documentId: string;
  /** Null to count every version, as the app's "All versions". */
  contentPaths: string[] | null;
  links: ScopeLink[];
};

/**
 * The document, after the caller's read right, and the links its analytics
 * screen counts: the document's own links and, for a file in a room, the
 * room's links. `linkId` narrows to one of them; another id answers 404.
 */
export const loadDocumentScope = async (
  supabase: ServiceClient,
  caller: ServiceCaller,
  input: DocumentInput,
): Promise<ServiceResult<{ scope: DocumentScope }>> => {
  const workspaceId = caller.workspaceId.toLowerCase();
  const document = await supabase
    .from("documents")
    .select("id, workspace_id, data_room_id, storage_path")
    .eq("id", input.documentId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (document.error) {
    throw new AnalyticsReadError("document lookup", { cause: document.error });
  }
  if (!document.data) return serviceNotFound("Document not found");

  const roomId = document.data.data_room_id;
  const allowed = await readCallerPermission(
    caller,
    roomId
      ? { kind: "data_room.read", roomId }
      : { kind: "workspace_documents.read" },
  );
  if (allowed === null) throw new AnalyticsReadError("access");
  if (!allowed) return serviceNotFound("Document not found");

  const linkRows = await fetchAllRows((from, to) => {
    const query = supabase
      .from("links")
      .select("id, collect_email_for_analytics")
      .eq("workspace_id", workspaceId);
    const scoped = roomId
      ? query.or(`document_id.eq.${input.documentId},data_room_id.eq.${roomId}`)
      : query.eq("document_id", input.documentId);
    return scoped.order("id", { ascending: true }).range(from, to);
  });

  let links: ScopeLink[] = linkRows.map((row) => ({
    id: row.id,
    collectsEmail: row.collect_email_for_analytics === true,
  }));
  if (input.linkId) {
    links = links.filter((link) => link.id === input.linkId);
    if (links.length === 0) return serviceNotFound("Link not found");
  }

  const storagePath = document.data.storage_path;
  return serviceOk({
    scope: {
      workspaceId,
      documentId: document.data.id,
      contentPaths:
        input.versions === "all" || !storagePath ? null : [storagePath],
      links,
    },
  });
};

type LinkMetrics = {
  linkId: string;
  views: number;
  uniqueViewers: number;
  downloads: number;
  revisits: number;
  timeMs: number;
  pageViews: number;
  lastSeenAt: string | null;
};

/** `get_document_link_metrics_v2`, one row per link asked for. */
const readLinkMetrics = async (
  supabase: ServiceClient,
  scope: DocumentScope,
  linkIds: string[],
  period: { fromTs: string; toTs: string },
): Promise<LinkMetrics[]> => {
  if (linkIds.length === 0) return [];
  const rows = await fetchAllRows((from, to) =>
    supabase
      .rpc("get_document_link_metrics_v2", {
        p_workspace_id: scope.workspaceId,
        p_document_id: scope.documentId,
        p_link_ids: linkIds,
        p_content_paths: scope.contentPaths ?? undefined,
        p_from_ts: period.fromTs,
        p_to_ts: period.toTs,
      })
      .order("link_id", { ascending: true })
      .range(from, to),
  );
  return rows.map((row) => ({
    linkId: row.link_id,
    views: toCount(row.total_views),
    uniqueViewers: toCount(row.unique_viewers),
    downloads: toCount(row.total_downloads),
    revisits: toCount(row.total_revisits),
    timeMs: toCount(row.total_time_ms),
    pageViews: toCount(row.total_page_views),
    lastSeenAt: toInstant(row.last_seen_at),
  }));
};

/** Whether anything was recorded: a view, download, time or a last visit. */
const hasRecordedActivity = (rows: LinkMetrics[]): boolean =>
  rows.some(
    (row) =>
      row.lastSeenAt !== null ||
      row.views > 0 ||
      row.downloads > 0 ||
      row.timeMs > 0 ||
      row.pageViews > 0,
  );

/**
 * Validates the caller and input, then runs the operation. Never throws: an
 * unexpected error answers 500 (503 for a list that failed part way).
 */
export const runOperation = async <Input, Payload extends object>(
  operation: string,
  rawCaller: unknown,
  rawInput: unknown,
  schema: z.ZodType<Input>,
  run: (
    supabase: ServiceClient,
    caller: ServiceCaller,
    input: Input,
  ) => Promise<ServiceResult<Payload>>,
): Promise<ServiceResult<Payload>> => {
  const callerResult = parseServiceCaller(rawCaller);
  if (!callerResult.ok) return callerResult;
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) return inputFailure(parsed.error);
  try {
    return await run(
      createSupabaseServiceClient(),
      callerResult.caller,
      parsed.data,
    );
  } catch (error) {
    return failureFromError(operation, error);
  }
};

/**
 * The common start of the document operations: the scope, then the period.
 * `null` scope means the period is outside retention.
 */
const withDocumentScope = async <Data>(
  supabase: ServiceClient,
  caller: ServiceCaller,
  input: DocumentInput,
  read: (
    scope: DocumentScope,
    period: { fromTs: string; toTs: string; answer: AnswerPeriod },
  ) => Promise<ExtensionAnalyticsAnswer<Data>>,
): Promise<ServiceResult<AnalyticsPayload<Data>>> => {
  const scopeResult = await loadDocumentScope(supabase, caller, input);
  if (!scopeResult.ok) return scopeResult;
  const period = resolveAnalyticsPeriod(input);
  if (!period.inRetention) {
    return serviceOk({ analytics: noData<Data>(period.answer) });
  }
  return serviceOk({ analytics: await read(scopeResult.scope, period) });
};

// ---------------------------------------------------------------------------
// Room
// ---------------------------------------------------------------------------

/**
 * A room's totals, as its pages show them (`get_data_room_metrics_v2`):
 * views, downloads and time on the room's files through the room's links, and
 * the room's viewers. One person who opens several files is one viewer; without
 * a stored email they count once for each link and browser.
 */
export const readRoomAnalytics = (
  caller: ServiceCaller,
  input: ExtensionAnalyticsPeriod & { dataRoomId: string },
): Promise<ServiceResult<AnalyticsPayload<ExtensionRoomAnalytics>>> =>
  runOperation(
    "room",
    caller,
    input,
    roomInputSchema,
    async (supabase, parsedCaller, parsedInput) => {
      const allowed = await readCallerPermission(parsedCaller, {
        kind: "data_room.read",
        roomId: parsedInput.dataRoomId,
      });
      if (allowed === null) throw new AnalyticsReadError("access");
      if (!allowed) return serviceNotFound("Data room not found");

      const period = resolveAnalyticsPeriod(parsedInput);
      if (!period.inRetention) {
        return serviceOk({
          analytics: noData<ExtensionRoomAnalytics>(period.answer),
        });
      }

      const { data, error } = await supabase.rpc("get_data_room_metrics_v2", {
        p_workspace_id: parsedCaller.workspaceId,
        p_data_room_ids: [parsedInput.dataRoomId],
        p_from_ts: period.fromTs,
        p_to_ts: period.toTs,
      });
      if (error) {
        throw new AnalyticsReadError("room metrics", { cause: error });
      }
      const row = (data ?? []).find(
        (entry) => entry.data_room_id === parsedInput.dataRoomId,
      );
      const totals: ExtensionRoomAnalytics = {
        dataRoomId: parsedInput.dataRoomId,
        views: toCount(row?.total_views),
        uniqueViews: toCount(row?.unique_views),
        downloads: toCount(row?.total_downloads),
        timeMs: toCount(row?.total_time_ms),
      };
      const recorded =
        totals.views > 0 ||
        totals.uniqueViews > 0 ||
        totals.downloads > 0 ||
        totals.timeMs > 0;
      return serviceOk({
        analytics: recorded
          ? withData(period.answer, totals)
          : noData<ExtensionRoomAnalytics>(period.answer),
      });
    },
  );

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

/**
 * A document's totals and per-link numbers, as the document analytics screen
 * adds them up (`get_document_link_metrics_v2`; unique viewers and revisits
 * are summed per link, as there).
 */
export const readDocumentAnalytics = (
  caller: ServiceCaller,
  input: ExtensionDocumentAnalyticsInput,
): Promise<ServiceResult<AnalyticsPayload<ExtensionDocumentAnalytics>>> =>
  runOperation(
    "document",
    caller,
    input,
    documentInputSchema,
    (supabase, parsedCaller, parsedInput) =>
      withDocumentScope<ExtensionDocumentAnalytics>(
        supabase,
        parsedCaller,
        parsedInput,
        async (scope, period) => {
          const rows = await readLinkMetrics(
            supabase,
            scope,
            scope.links.map((link) => link.id),
            period,
          );
          if (!hasRecordedActivity(rows)) return noData(period.answer);

          const totals = rows.reduce(
            (acc, row) => ({
              views: acc.views + row.views,
              uniqueViewers: acc.uniqueViewers + row.uniqueViewers,
              pageViews: acc.pageViews + row.pageViews,
              revisits: acc.revisits + row.revisits,
              downloads: acc.downloads + row.downloads,
              timeMs: acc.timeMs + row.timeMs,
              lastSeenAt: laterInstant(acc.lastSeenAt, row.lastSeenAt),
            }),
            {
              views: 0,
              uniqueViewers: 0,
              pageViews: 0,
              revisits: 0,
              downloads: 0,
              timeMs: 0,
              lastSeenAt: null as string | null,
            },
          );
          return withData(period.answer, {
            documentId: scope.documentId,
            ...totals,
            links: rows.map((row) => ({
              linkId: row.linkId,
              views: row.views,
              uniqueViewers: row.uniqueViewers,
              downloads: row.downloads,
              timeMs: row.timeMs,
              lastSeenAt: row.lastSeenAt,
            })),
          });
        },
      ),
  );

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

type DownloadsData = {
  total: number;
  byLink: ReadonlyArray<{ linkId: string; downloads: number }>;
};

/** The document's downloads, in total and per link. */
export const readDocumentDownloads = (
  caller: ServiceCaller,
  input: ExtensionDocumentAnalyticsInput,
): Promise<ServiceResult<AnalyticsPayload<DownloadsData>>> =>
  runOperation(
    "downloads",
    caller,
    input,
    documentInputSchema,
    (supabase, parsedCaller, parsedInput) =>
      withDocumentScope<DownloadsData>(
        supabase,
        parsedCaller,
        parsedInput,
        async (scope, period) => {
          const rows = await readLinkMetrics(
            supabase,
            scope,
            scope.links.map((link) => link.id),
            period,
          );
          if (!hasRecordedActivity(rows)) return noData(period.answer);
          return withData(period.answer, {
            total: rows.reduce((sum, row) => sum + row.downloads, 0),
            byLink: rows.map((row) => ({
              linkId: row.linkId,
              downloads: row.downloads,
            })),
          });
        },
      ),
  );

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

type PagesData = { pages: readonly ExtensionAnalyticsPage[] };

/**
 * Time on each page (one-based), as the screen's page chart
 * (`get_document_page_attention_v2`). A document with activity but no page
 * time (a video, say) has an empty list.
 */
export const readDocumentPages = (
  caller: ServiceCaller,
  input: ExtensionDocumentAnalyticsInput,
): Promise<ServiceResult<AnalyticsPayload<PagesData>>> =>
  runOperation(
    "pages",
    caller,
    input,
    documentInputSchema,
    (supabase, parsedCaller, parsedInput) =>
      withDocumentScope<PagesData>(
        supabase,
        parsedCaller,
        parsedInput,
        async (scope, period) => {
          const linkIds = scope.links.map((link) => link.id);
          const metrics = await readLinkMetrics(
            supabase,
            scope,
            linkIds,
            period,
          );
          if (!hasRecordedActivity(metrics)) return noData(period.answer);

          const rows = await fetchAllRows((from, to) =>
            supabase
              .rpc("get_document_page_attention_v2", {
                p_workspace_id: scope.workspaceId,
                p_document_id: scope.documentId,
                p_link_ids: linkIds,
                p_content_paths: scope.contentPaths ?? undefined,
                p_from_ts: period.fromTs,
                p_to_ts: period.toTs,
              })
              .order("page_number", { ascending: true })
              .range(from, to),
          );
          const totals = new Map<number, number>();
          rows.forEach((row) => {
            if (!Number.isInteger(row.page_number) || row.page_number < 1) {
              return;
            }
            totals.set(
              row.page_number,
              (totals.get(row.page_number) ?? 0) + toCount(row.total_time_ms),
            );
          });
          return withData(period.answer, {
            pages: Array.from(totals.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([pageNumber, timeMs]) => ({ pageNumber, timeMs })),
          });
        },
      ),
  );

// ---------------------------------------------------------------------------
// Visitors
// ---------------------------------------------------------------------------

type VisitorsData = { page: ServicePage<ExtensionAnalyticsVisitor> };

const cursorSchema = z
  .object({
    t: instantSchema,
    k: z.string().regex(VIEWER_KEY_PATTERN),
    l: uuidSchema,
  })
  .strict();

type VisitorCursor = z.output<typeof cursorSchema>;

const encodeCursor = (visitor: ExtensionAnalyticsVisitor): string =>
  Buffer.from(
    JSON.stringify({
      t: visitor.lastSeenAt,
      k: visitor.viewerKey,
      l: visitor.linkId,
    }),
    "utf8",
  ).toString("base64url");

const decodeCursor = (cursor: string): VisitorCursor | null => {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

/** An opaque visitor id, stable within the workspace; never the raw key. */
const opaqueViewerKey = (workspaceId: string, viewerKey: string): string =>
  `vw_${createHash("sha256")
    .update(`${workspaceId}:${viewerKey}`)
    .digest("hex")
    .slice(0, 32)}`;

/** Newest first, then viewer key, then link id: a total order. */
const compareVisitors = (
  a: { lastSeenAt: string; viewerKey: string; linkId: string },
  b: { lastSeenAt: string; viewerKey: string; linkId: string },
): number => {
  const byTime =
    new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime();
  if (byTime !== 0) return byTime;
  if (a.viewerKey !== b.viewerKey) return a.viewerKey < b.viewerKey ? -1 : 1;
  if (a.linkId !== b.linkId) return a.linkId < b.linkId ? -1 : 1;
  return 0;
};

/**
 * The document's identified visitors, one entry per visitor and link, with
 * keyset paging. Only links that collect email for analytics are read, as the
 * screen shows viewer insights only for them. Without such a link, or with no
 * activity recorded on them in the period, the answer has no data.
 */
export const readDocumentVisitors = (
  caller: ServiceCaller,
  input: ExtensionDocumentAnalyticsInput & ServicePageRequest,
): Promise<ServiceResult<AnalyticsPayload<VisitorsData>>> =>
  runOperation(
    "visitors",
    caller,
    input,
    visitorsInputSchema,
    async (supabase, parsedCaller, parsedInput) => {
      const cursor = parsedInput.cursor
        ? decodeCursor(parsedInput.cursor)
        : null;
      if (parsedInput.cursor && !cursor) {
        return serviceInvalidInput("cursor: The cursor is not valid.");
      }
      const limit = parsedInput.limit ?? VISITOR_PAGE_DEFAULT;

      return withDocumentScope<VisitorsData>(
        supabase,
        parsedCaller,
        parsedInput,
        async (scope, period) => {
          const linkIds = scope.links
            .filter((link) => link.collectsEmail)
            .map((link) => link.id);
          if (linkIds.length === 0) return noData(period.answer);

          const metrics = await readLinkMetrics(
            supabase,
            scope,
            linkIds,
            period,
          );
          if (!hasRecordedActivity(metrics)) return noData(period.answer);

          const rows = await fetchAllRows(
            (from, to) =>
              supabase
                .rpc("get_document_viewer_insights_v2", {
                  p_workspace_id: scope.workspaceId,
                  p_document_id: scope.documentId,
                  p_link_ids: linkIds,
                  p_content_paths: scope.contentPaths ?? undefined,
                  p_from_ts: period.fromTs,
                  p_to_ts: period.toTs,
                })
                .order("last_seen_at", { ascending: false })
                .order("viewer_key", { ascending: true })
                .order("viewer_email", { ascending: true })
                .order("document_id", { ascending: true })
                .order("link_id", { ascending: true })
                .order("content_path", { ascending: true })
                .range(from, to),
            { maxRows: VISITOR_ROWS_MAX },
          );

          // One entry per visitor and link; versions add up, as on screen.
          const visitors = new Map<string, ExtensionAnalyticsVisitor>();
          rows.forEach((row) => {
            const email = (row.viewer_email ?? "").trim();
            const lastSeenAt = toInstant(row.last_seen_at);
            if (!email || !row.viewer_key || !lastSeenAt) return;
            const viewerKey = opaqueViewerKey(
              scope.workspaceId,
              row.viewer_key,
            );
            const key = `${viewerKey}:${row.link_id}`;
            const existing = visitors.get(key);
            if (!existing) {
              visitors.set(key, {
                viewerKey,
                email,
                linkId: row.link_id,
                views: toCount(row.view_count),
                downloads: toCount(row.download_count),
                timeMs: toCount(row.total_time_ms),
                lastSeenAt,
              });
              return;
            }
            visitors.set(key, {
              ...existing,
              views: existing.views + toCount(row.view_count),
              downloads: existing.downloads + toCount(row.download_count),
              timeMs: existing.timeMs + toCount(row.total_time_ms),
              lastSeenAt:
                laterInstant(existing.lastSeenAt, lastSeenAt) ?? lastSeenAt,
            });
          });

          const ordered = Array.from(visitors.values()).sort(compareVisitors);
          const after = cursor
            ? ordered.filter(
                (visitor) =>
                  compareVisitors(visitor, {
                    lastSeenAt: cursor.t,
                    viewerKey: cursor.k,
                    linkId: cursor.l,
                  }) > 0,
              )
            : ordered;
          const items = after.slice(0, limit);
          const last = items[items.length - 1];
          return withData(period.answer, {
            page: {
              items,
              nextCursor:
                after.length > limit && last ? encodeCursor(last) : null,
            },
          });
        },
      );
    },
  );

// ---------------------------------------------------------------------------
// Host service
// ---------------------------------------------------------------------------

/**
 * The five operations in the shape of `services.analytics`. The host passes
 * the add-on's caller straight in: each operation validates it again.
 */
export const analyticsReadService = {
  room: readRoomAnalytics,
  document: readDocumentAnalytics,
  visitors: readDocumentVisitors,
  pages: readDocumentPages,
  downloads: readDocumentDownloads,
} satisfies ExtensionAnalyticsService;
