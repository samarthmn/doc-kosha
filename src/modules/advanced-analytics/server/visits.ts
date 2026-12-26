import "server-only";

import { createHmac } from "node:crypto";
import type {
  ExtensionAnalyticsVisit,
  ExtensionAnalyticsVisitsData,
  ExtensionAnalyticsVisitsInput,
} from "@dockosha/extension-api";
import { z } from "zod";
import { serverEnv } from "@/lib/env";
import { IncompleteListError } from "@/lib/pagedQuery";
import {
  readCallerPermission,
  serviceInvalidInput,
  serviceNotFound,
  serviceOk,
  type ServiceCaller,
  type ServiceResult,
} from "@/server/serviceCaller";
import {
  AnalyticsReadError,
  loadDocumentScope,
  noData,
  PERIOD_ORDER_ISSUE,
  periodIsOrdered,
  periodShape,
  resolveAnalyticsPeriod,
  runOperation,
  uuidSchema,
  withData,
  type AnalyticsPayload,
  type ServiceClient,
} from "./analyticsRead";

// Who read what on which day, for an explicit caller: `services.analytics.visits`
// of `@dockosha/extension-api`.
//
// The numbers come from the rows behind the "Viewer insights" of the analytics
// screens, split by UTC day (`get_visits_by_day`), so the visits of a period
// add up to what the screen shows for it. The bot filter and the limit on each
// reported time apply when an event is recorded, and the period follows the
// same 365 days as the other reads. The SQL functions check no rights: the
// caller is checked here, with the read right the screen needs.
//
// A visitor is listed only where the screen shows their email: they verified
// it, the link collected it, and a link of the file or room still collects
// emails. Everybody else is part of `hiddenVisitors`.

const DAY_MS = 24 * 60 * 60 * 1000;
const VISIT_PAGE_DEFAULT = 100;
const VISIT_PAGE_MAX = 500;
/** Visits asked for per request, below the API's cap of 1,000 rows. */
const VISIT_ROWS_PER_READ = 500;
/** Most visits read for one answer; only a single day can come near it. */
const VISIT_ROWS_MAX = 100_000;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VIEWER_KEY_PATTERN = /^vw_[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

const visitsInputSchema = z
  .object({
    ...periodShape,
    scope: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("document"),
          documentId: uuidSchema,
          versions: z.enum(["current", "all"]).nullish(),
        })
        .strict(),
      z
        .object({ kind: z.literal("data_room"), dataRoomId: uuidSchema })
        .strict(),
    ]),
    limit: z.number().int().min(1).max(VISIT_PAGE_MAX).optional(),
    cursor: z.string().min(1).max(512).nullish(),
  })
  .strict()
  .refine(periodIsOrdered, PERIOD_ORDER_ISSUE);

type VisitsScopeInput = z.output<typeof visitsInputSchema>["scope"];

// ---------------------------------------------------------------------------
// Visitor key, order and cursor
// ---------------------------------------------------------------------------

/**
 * One id for one email in one workspace, on every link, file and day. It is
 * keyed with the server's secret: a plain hash of an email can be confirmed by
 * hashing guesses, and this id goes where the email must not. A new
 * `COOKIE_SECRET` gives every visitor a new id.
 */
const visitorKey = (workspaceId: string, email: string): string =>
  `vw_${createHmac("sha256", serverEnv.COOKIE_SECRET)
    .update(`analytics-visitor:v1:${workspaceId}:${email}`)
    .digest("hex")
    .slice(0, 32)}`;

type VisitPosition = Pick<
  ExtensionAnalyticsVisit,
  "day" | "viewerKey" | "documentId"
>;

const compareText = (a: string, b: string): number =>
  a === b ? 0 : a < b ? -1 : 1;

/** Oldest day first, then visitor, then file: a total order. */
const compareVisits = (a: VisitPosition, b: VisitPosition): number =>
  compareText(a.day, b.day) ||
  compareText(a.viewerKey, b.viewerKey) ||
  compareText(a.documentId, b.documentId);

const cursorSchema = z
  .object({
    d: z.string().regex(DAY_PATTERN).date(),
    k: z.string().regex(VIEWER_KEY_PATTERN),
    f: uuidSchema,
  })
  .strict();

const encodeCursor = (visit: VisitPosition): string =>
  Buffer.from(
    JSON.stringify({ d: visit.day, k: visit.viewerKey, f: visit.documentId }),
    "utf8",
  ).toString("base64url");

const decodeCursor = (cursor: string): VisitPosition | null => {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    if (!parsed.success) return null;
    const { d, k, f } = parsed.data;
    return { day: d, viewerKey: k, documentId: f };
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

const countSchema = z.number().int().nonnegative();

const visitRowsSchema = z.array(
  z.object({
    visit_day: z.string().regex(DAY_PATTERN),
    viewer_email: z.string().min(1),
    document_id: uuidSchema,
    view_count: countSchema,
    download_count: countSchema,
    total_time_ms: countSchema,
    pages: z.array(
      z.object({
        pageNumber: z.number().int().positive(),
        views: countSchema,
        timeMs: countSchema,
      }),
    ),
  }),
);

type VisitRow = z.output<typeof visitRowsSchema>[number];

const summaryRowsSchema = z
  .array(
    z.object({
      hidden_visitors: countSchema,
      recorded_days: z.array(z.string().regex(DAY_PATTERN)),
    }),
  )
  .length(1);

type VisitsScopeArgs = {
  p_workspace_id: string;
  p_document_id: string | null;
  p_data_room_id: string | null;
  p_link_ids: string[] | null;
  p_content_paths: string[] | null;
};

// The functions from 20261227100600_visits.sql are newer than the generated
// database types, so they are called through this narrow shape.
type VisitsClient = {
  rpc(
    fn: "get_visits_by_day",
    args: VisitsScopeArgs & {
      p_from_day: string;
      p_to_day: string;
      p_after_day: string | null;
      p_after_email: string | null;
      p_after_document_id: string | null;
      p_limit: number;
    },
  ): PromiseLike<{ data: unknown; error: unknown }>;
  rpc(
    fn: "get_visits_summary",
    args: VisitsScopeArgs & {
      p_emails_shown: boolean;
      p_from_day: string;
      p_to_day: string;
    },
  ): PromiseLike<{ data: unknown; error: unknown }>;
};

type VisitsScope = {
  args: VisitsScopeArgs;
  /** Whether the analytics screen shows visitors by email here. */
  emailsShown: boolean;
};

/** The file or room, after the caller's read right; otherwise 404. */
const loadVisitsScope = async (
  supabase: ServiceClient,
  caller: ServiceCaller,
  scope: VisitsScopeInput,
): Promise<ServiceResult<{ scope: VisitsScope }>> => {
  if (scope.kind === "document") {
    const result = await loadDocumentScope(supabase, caller, {
      documentId: scope.documentId,
      versions: scope.versions,
    });
    if (!result.ok) return result;
    const { workspaceId, documentId, contentPaths, links } = result.scope;
    return serviceOk({
      scope: {
        args: {
          p_workspace_id: workspaceId,
          p_document_id: documentId,
          p_data_room_id: null,
          p_link_ids: links.map((link) => link.id),
          p_content_paths: contentPaths,
        },
        emailsShown: links.some((link) => link.collectsEmail),
      },
    });
  }

  const allowed = await readCallerPermission(caller, {
    kind: "data_room.read",
    roomId: scope.dataRoomId,
  });
  if (allowed === null) throw new AnalyticsReadError("access");
  if (!allowed) return serviceNotFound("Data room not found");

  // As on the room's screen: every file in the room now, through any link, and
  // emails once one of the room's links collects them.
  const collecting = await supabase
    .from("links")
    .select("id")
    .eq("workspace_id", caller.workspaceId)
    .eq("data_room_id", scope.dataRoomId)
    .eq("collect_email_for_analytics", true)
    .limit(1);
  if (collecting.error) {
    throw new AnalyticsReadError("room links", { cause: collecting.error });
  }
  return serviceOk({
    scope: {
      args: {
        p_workspace_id: caller.workspaceId,
        p_document_id: null,
        p_data_room_id: scope.dataRoomId,
        p_link_ids: null,
        p_content_paths: null,
      },
      emailsShown: collecting.data.length > 0,
    },
  });
};

type DayRange = { firstDay: string; lastDay: string };

const readSummary = async (
  supabase: ServiceClient,
  scope: VisitsScope,
  range: DayRange,
): Promise<{ hiddenVisitors: number; recordedDays: Set<string> }> => {
  const client = supabase as unknown as VisitsClient;
  const { data, error } = await client.rpc("get_visits_summary", {
    ...scope.args,
    p_emails_shown: scope.emailsShown,
    p_from_day: range.firstDay,
    p_to_day: range.lastDay,
  });
  if (error) throw new AnalyticsReadError("visits summary", { cause: error });
  const parsed = summaryRowsSchema.safeParse(data);
  if (!parsed.success) {
    throw new AnalyticsReadError("visits summary answer", {
      cause: parsed.error,
    });
  }
  const [summary] = parsed.data;
  return {
    hiddenVisitors: summary?.hidden_visitors ?? 0,
    recordedDays: new Set(summary?.recorded_days ?? []),
  };
};

const toVisit = (
  workspaceId: string,
  row: VisitRow,
): ExtensionAnalyticsVisit => ({
  day: row.visit_day,
  viewerKey: visitorKey(workspaceId, row.viewer_email),
  email: row.viewer_email,
  documentId: row.document_id,
  views: row.view_count,
  downloads: row.download_count,
  timeMs: row.total_time_ms,
  pages: row.pages,
});

/**
 * The visits after the cursor, in order, at least `wanted` of them unless the
 * period ends first. The database orders a day by email, the answer by the
 * visitor's key (so no cursor holds an email). Days are therefore read whole
 * and sorted here, and reading stops at the first day that brings enough.
 */
const readVisitsAfter = async (
  supabase: ServiceClient,
  scope: VisitsScope,
  range: DayRange,
  cursor: VisitPosition | null,
  wanted: number,
): Promise<ExtensionAnalyticsVisit[]> => {
  const client = supabase as unknown as VisitsClient;
  const firstDay =
    cursor && cursor.day > range.firstDay ? cursor.day : range.firstDay;
  if (firstDay > range.lastDay) return [];

  const visits: ExtensionAnalyticsVisit[] = [];
  let sameDay: ExtensionAnalyticsVisit[] = [];
  const closeDay = () => {
    for (const visit of sameDay.sort(compareVisits)) {
      if (!cursor || compareVisits(visit, cursor) > 0) visits.push(visit);
    }
    sameDay = [];
  };

  let after: VisitRow | undefined;
  let rowsRead = 0;
  while (true) {
    const { data, error } = await client.rpc("get_visits_by_day", {
      ...scope.args,
      p_from_day: firstDay,
      p_to_day: range.lastDay,
      p_after_day: after?.visit_day ?? null,
      p_after_email: after?.viewer_email ?? null,
      p_after_document_id: after?.document_id ?? null,
      p_limit: VISIT_ROWS_PER_READ,
    });
    if (error) throw new AnalyticsReadError("visits", { cause: error });
    const parsed = visitRowsSchema.safeParse(data);
    if (!parsed.success) {
      throw new AnalyticsReadError("visits answer", { cause: parsed.error });
    }
    const rows = parsed.data;
    // Only an empty read ends the list: the API may return fewer than asked.
    if (rows.length === 0) {
      closeDay();
      return visits;
    }
    rowsRead += rows.length;
    if (rowsRead > VISIT_ROWS_MAX) {
      throw new IncompleteListError("too_many_rows");
    }
    for (const row of rows) {
      if (sameDay[0] && sameDay[0].day !== row.visit_day) {
        closeDay();
        if (visits.length >= wanted) return visits;
      }
      sameDay.push(toVisit(scope.args.p_workspace_id, row));
    }
    after = rows[rows.length - 1];
  }
};

/** Every day of the range that has no recorded activity, ascending. */
const daysWithout = (range: DayRange, recorded: Set<string>): string[] => {
  const days: string[] = [];
  const last = Date.parse(`${range.lastDay}T00:00:00Z`);
  for (
    let time = Date.parse(`${range.firstDay}T00:00:00Z`);
    time <= last;
    time += DAY_MS
  ) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (!recorded.has(day)) days.push(day);
  }
  return days;
};

// ---------------------------------------------------------------------------
// Operation
// ---------------------------------------------------------------------------

/**
 * Visits by day of a file or a room, with keyset paging. `hiddenVisitors` and
 * `daysWithoutData` describe the whole period on every page. Nothing recorded
 * in the period answers `dataAvailable: false`.
 */
export const readAnalyticsVisits = (
  caller: ServiceCaller,
  input: ExtensionAnalyticsVisitsInput,
): Promise<ServiceResult<AnalyticsPayload<ExtensionAnalyticsVisitsData>>> =>
  runOperation(
    "visits",
    caller,
    input,
    visitsInputSchema,
    async (supabase, parsedCaller, parsedInput) => {
      const cursor = parsedInput.cursor
        ? decodeCursor(parsedInput.cursor)
        : null;
      if (parsedInput.cursor && !cursor) {
        return serviceInvalidInput("cursor: The cursor is not valid.");
      }
      const limit = parsedInput.limit ?? VISIT_PAGE_DEFAULT;

      const scopeResult = await loadVisitsScope(
        supabase,
        parsedCaller,
        parsedInput.scope,
      );
      if (!scopeResult.ok) return scopeResult;
      const { scope } = scopeResult;

      const period = resolveAnalyticsPeriod(parsedInput);
      if (!period.inRetention) {
        return serviceOk({
          analytics: noData<ExtensionAnalyticsVisitsData>(period.answer),
        });
      }
      const range: DayRange = {
        firstDay: period.fromTs.slice(0, 10),
        lastDay: period.toTs.slice(0, 10),
      };

      const [summary, visits] = await Promise.all([
        readSummary(supabase, scope, range),
        scope.emailsShown
          ? readVisitsAfter(supabase, scope, range, cursor, limit + 1)
          : [],
      ]);
      if (summary.recordedDays.size === 0) {
        return serviceOk({
          analytics: noData<ExtensionAnalyticsVisitsData>(period.answer),
        });
      }

      const items = visits.slice(0, limit);
      const last = items[items.length - 1];
      return serviceOk({
        analytics: withData<ExtensionAnalyticsVisitsData>(period.answer, {
          page: {
            items,
            nextCursor:
              visits.length > limit && last ? encodeCursor(last) : null,
          },
          hiddenVisitors: summary.hiddenVisitors,
          daysWithoutData: daysWithout(range, summary.recordedDays),
        }),
      });
    },
  );
