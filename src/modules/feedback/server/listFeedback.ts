import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { z } from "zod";

import { toCsv } from "@/lib/csv";
import type { Database } from "@/types/generated/supabase";
import { readFeedbackMessage } from "../feedbackMessage";
import type { FeedbackListItem, FeedbackListPage } from "../types";

/** Feedback cards per page in analytics. */
const FEEDBACK_PAGE_SIZE = 25;
/** The export refuses (413) rather than cut a file short past these. */
export const FEEDBACK_EXPORT_MAX_ROWS = 5_000;
const FEEDBACK_EXPORT_MAX_BYTES = 4 * 1024 * 1024;
// The database returns at most 1,000 rows per request.
const EXPORT_PAGE_SIZE = 1_000;
// Room file titles are looked up this many ids at a time.
const FILE_LOOKUP_CHUNK = 100;

type FeedbackRequestDeps = {
  createSupabaseServerClient: () => Promise<SupabaseClient<Database>>;
};

type FeedbackCursor = { createdAt: string; id: string };

type FeedbackResource =
  | { kind: "document"; id: string; workspaceId: string; title: string }
  | { kind: "data_room"; id: string; workspaceId: string; name: string };

// A database timestamp: only digits, separators and an offset, so it can sit
// inside a quoted filter value.
const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

const cursorSchema = z.object({
  c: z.string().regex(TIMESTAMP),
  i: z.string().uuid(),
});

export const encodeFeedbackCursor = (position: FeedbackCursor): string =>
  Buffer.from(
    JSON.stringify({ c: position.createdAt, i: position.id }),
    "utf8",
  ).toString("base64url");

export const decodeFeedbackCursor = (cursor: string): FeedbackCursor | null => {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    return parsed.success
      ? { createdAt: parsed.data.c, id: parsed.data.i }
      : null;
  } catch {
    return null;
  }
};

const querySchema = z.object({
  resourceType: z.enum(["document", "data_room"]),
  resourceId: z.string().uuid(),
  cursor: z.string().min(1).max(512).optional(),
});

const feedbackRowSchema = z.object({
  id: z.string(),
  created_at: z.string(),
  submission: z.unknown(),
  viewer_email: z.string().nullable(),
  link_id: z.string().nullable(),
  resource_type: z.string(),
  resource_id: z.string(),
  links: z
    .object({ name: z.string().nullable().optional() })
    .nullable()
    .optional(),
});

type FeedbackRow = z.infer<typeof feedbackRowSchema>;

const noStore = { "Cache-Control": "no-store" };

const errorResponse = (status: number, code: string, error: string) =>
  NextResponse.json({ error, code }, { status, headers: noStore });

const loadResource = async (
  supabase: SupabaseClient<Database>,
  query: z.infer<typeof querySchema>,
): Promise<FeedbackResource | null> => {
  if (query.resourceType === "document") {
    const { data, error } = await supabase
      .from("documents")
      .select("id, workspace_id, title")
      .eq("id", query.resourceId)
      .maybeSingle();
    if (error) throw error;
    return data
      ? {
          kind: "document",
          id: data.id,
          workspaceId: data.workspace_id,
          title: data.title || "Untitled document",
        }
      : null;
  }
  const { data, error } = await supabase
    .from("data_rooms")
    .select("id, workspace_id, name")
    .eq("id", query.resourceId)
    .maybeSingle();
  if (error) throw error;
  return data
    ? {
        kind: "data_room",
        id: data.id,
        workspaceId: data.workspace_id,
        name: data.name || "Untitled data room",
      }
    : null;
};

type Authorized = {
  supabase: SupabaseClient<Database>;
  resource: FeedbackResource;
  cursor: FeedbackCursor | null;
};

/**
 * The signed-in member's own session decides: the document or room must be
 * one RLS lets them open (404 otherwise), and they must be a member (403).
 * The export also needs the owner, the same check as the viewer-insights
 * export, because feedback can carry viewer emails.
 */
const authorize = async (
  req: Request,
  deps: FeedbackRequestDeps,
  options: { ownerOnly: boolean },
): Promise<Authorized | Response> => {
  const searchParams = new URL(req.url).searchParams;
  const parsed = querySchema.safeParse({
    resourceType: searchParams.get("resourceType") ?? undefined,
    resourceId: searchParams.get("resourceId") ?? undefined,
    cursor: searchParams.get("cursor") ?? undefined,
  });
  if (!parsed.success) {
    return errorResponse(400, "INVALID_REQUEST", "Invalid request");
  }
  const cursor = parsed.data.cursor
    ? decodeFeedbackCursor(parsed.data.cursor)
    : null;
  if (parsed.data.cursor && !cursor) {
    return errorResponse(400, "INVALID_CURSOR", "Invalid cursor");
  }

  const supabase = await deps.createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return errorResponse(401, "UNAUTHORIZED", "Unauthorized");
  }

  const resource = await loadResource(supabase, parsed.data);
  if (!resource) {
    return errorResponse(404, "NOT_FOUND", "Not found");
  }

  const { data: isMember, error: memberError } = await supabase.rpc(
    "is_workspace_member",
    { ws: resource.workspaceId },
  );
  if (memberError) {
    return errorResponse(500, "SERVER_ERROR", "Server error");
  }
  if (!isMember) {
    return errorResponse(403, "FORBIDDEN", "Forbidden");
  }

  if (options.ownerOnly) {
    const { data: isOwner, error: ownerError } = await supabase.rpc(
      "has_workspace_role",
      { ws: resource.workspaceId, roles: ["owner"] },
    );
    if (ownerError) {
      return errorResponse(500, "SERVER_ERROR", "Server error");
    }
    if (!isOwner) {
      return errorResponse(403, "FORBIDDEN", "Forbidden");
    }
  }

  return { supabase, resource, cursor };
};

const FEEDBACK_COLUMNS =
  "id, created_at, submission, viewer_email, link_id, resource_type, resource_id";

// The computed field public.feedback_data_room_id(feedback): the room a row
// belongs to, also after its link was deleted. The generated types list it
// only as a function, so the filter takes its name as a plain string.
const FEEDBACK_ROOM_FIELD: string = "feedback_data_room_id";

// Newest first; the id breaks ties between rows saved at the same moment.
const keysetFilter = (after: FeedbackCursor): string =>
  `created_at.lt."${after.createdAt}",and(created_at.eq."${after.createdAt}",id.lt.${after.id})`;

const fetchFeedbackPage = async (
  supabase: SupabaseClient<Database>,
  resource: FeedbackResource,
  after: FeedbackCursor | null,
  limit: number,
): Promise<FeedbackRow[]> => {
  // A document lists all of its feedback, whichever link it came through. A
  // room lists the feedback that came through its links (on its files or on
  // the room itself), also after the link was deleted ("Deleted link").
  const base =
    resource.kind === "document"
      ? supabase
          .from("feedback")
          .select(`${FEEDBACK_COLUMNS}, links(name)`)
          .eq("resource_type", "document")
          .eq("resource_id", resource.id)
      : supabase
          .from("feedback")
          .select(`${FEEDBACK_COLUMNS}, links(name)`)
          .eq(FEEDBACK_ROOM_FIELD, resource.id);
  const ordered = base
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });
  const { data, error } = await (
    after ? ordered.or(keysetFilter(after)) : ordered
  ).limit(limit);
  if (error) throw error;
  return z.array(feedbackRowSchema).parse(data ?? []);
};

const loadRoomFileNames = async (
  supabase: SupabaseClient<Database>,
  rows: FeedbackRow[],
): Promise<Map<string, string>> => {
  const ids = Array.from(
    new Set(
      rows
        .filter((row) => row.resource_type === "document")
        .map((row) => row.resource_id),
    ),
  );
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += FILE_LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from("documents")
      .select("id, title")
      .in("id", ids.slice(start, start + FILE_LOOKUP_CHUNK));
    if (error) throw error;
    for (const document of data ?? []) {
      names.set(document.id, document.title || "Untitled document");
    }
  }
  return names;
};

const toItems = async (
  supabase: SupabaseClient<Database>,
  resource: FeedbackResource,
  rows: FeedbackRow[],
): Promise<FeedbackListItem[]> => {
  const roomFileNames =
    resource.kind === "data_room"
      ? await loadRoomFileNames(supabase, rows)
      : null;
  return rows.map((row) => ({
    id: row.id,
    message: readFeedbackMessage(row.submission),
    senderEmail: row.viewer_email,
    linkName:
      row.links?.name?.trim() ||
      (row.link_id ? "Untitled link" : "Deleted link"),
    fileName:
      resource.kind === "document"
        ? resource.title
        : row.resource_type === "document"
          ? (roomFileNames?.get(row.resource_id) ?? null)
          : null,
    createdAt: row.created_at,
  }));
};

/** GET /api/analytics/feedback: one page of a document's or room's feedback. */
export async function handleFeedbackListRequest(
  req: Request,
  deps: FeedbackRequestDeps,
): Promise<Response> {
  try {
    const authorized = await authorize(req, deps, { ownerOnly: false });
    if (authorized instanceof Response) return authorized;
    const { supabase, resource, cursor } = authorized;

    const rows = await fetchFeedbackPage(
      supabase,
      resource,
      cursor,
      FEEDBACK_PAGE_SIZE + 1,
    );
    const pageRows = rows.slice(0, FEEDBACK_PAGE_SIZE);
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      rows.length > FEEDBACK_PAGE_SIZE && last
        ? encodeFeedbackCursor({ createdAt: last.created_at, id: last.id })
        : null;

    const body: FeedbackListPage = {
      items: await toItems(supabase, resource, pageRows),
      nextCursor,
    };
    return NextResponse.json(body, { headers: noStore });
  } catch (error) {
    console.error("[analytics.feedback] list failed", error);
    return errorResponse(500, "SERVER_ERROR", "Server error");
  }
}

const toSafeFilename = (base: string): string => {
  const cleaned = base
    .trim()
    .replace(/[^\w.\- ]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const name = cleaned || "feedback";
  return name.toLowerCase().endsWith(".csv") ? name : `${name}.csv`;
};

const tooLarge = () =>
  errorResponse(
    413,
    "EXPORT_TOO_LARGE",
    `Too much feedback to export at once (at most ${FEEDBACK_EXPORT_MAX_ROWS} rows)`,
  );

/** GET /api/analytics/export/feedback: all of it as CSV, for the owner only. */
export async function handleFeedbackExportRequest(
  req: Request,
  deps: FeedbackRequestDeps,
): Promise<Response> {
  try {
    const authorized = await authorize(req, deps, { ownerOnly: true });
    if (authorized instanceof Response) return authorized;
    const { supabase, resource } = authorized;

    // A byte-order mark so spreadsheets read the file as UTF-8.
    const parts = [
      `\uFEFF${toCsv([
        ["created_at", "sender_email", "link_name", "file_name", "message"],
      ])}`,
    ];
    let bytes = Buffer.byteLength(parts[0] ?? "");
    let rowCount = 0;
    let after: FeedbackCursor | null = null;
    for (;;) {
      const rows = await fetchFeedbackPage(
        supabase,
        resource,
        after,
        EXPORT_PAGE_SIZE,
      );
      rowCount += rows.length;
      if (rowCount > FEEDBACK_EXPORT_MAX_ROWS) return tooLarge();

      const items = await toItems(supabase, resource, rows);
      const chunk = toCsv(
        items.map((item) => [
          item.createdAt,
          item.senderEmail,
          item.linkName,
          item.fileName,
          item.message,
        ]),
      );
      bytes += Buffer.byteLength(chunk);
      if (bytes > FEEDBACK_EXPORT_MAX_BYTES) return tooLarge();
      parts.push(chunk);

      const last = rows[rows.length - 1];
      if (rows.length < EXPORT_PAGE_SIZE || !last) break;
      after = { createdAt: last.created_at, id: last.id };
    }

    const title = resource.kind === "document" ? resource.title : resource.name;
    return new NextResponse(parts.join(""), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${toSafeFilename(`feedback-${title}`)}"`,
        ...noStore,
      },
    });
  } catch (error) {
    console.error("[analytics.export.feedback] failed", error);
    return errorResponse(500, "SERVER_ERROR", "Server error");
  }
}
