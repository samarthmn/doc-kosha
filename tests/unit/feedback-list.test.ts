import assert from "node:assert/strict";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/types/generated/supabase";

const list = import("@/modules/feedback/server/listFeedback");

const USER_ID = "10000000-0000-4000-8000-000000000001";
const WORKSPACE_ID = "20000000-0000-4000-8000-000000000001";
const LINK_ID = "30000000-0000-4000-8000-000000000001";
const DOCUMENT_ID = "60000000-0000-4000-8000-000000000001";
const ROOM_ID = "90000000-0000-4000-8000-000000000001";
const ROOM_FILE_ID = "60000000-0000-4000-8000-000000000002";

type FeedbackRow = {
  id: string;
  created_at: string;
  submission: unknown;
  viewer_email: string | null;
  link_id: string | null;
  resource_type: "document" | "data_room";
  resource_id: string;
  links: { name: string } | null;
};

const row = (
  index: number,
  overrides: Partial<FeedbackRow> = {},
): FeedbackRow => ({
  id: `70000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  created_at: `2026-12-13T10:${String(59 - (index % 60)).padStart(2, "0")}:00.123456+00:00`,
  submission: { message: `Feedback ${index}` },
  viewer_email: null,
  link_id: LINK_ID,
  resource_type: "document",
  resource_id: DOCUMENT_ID,
  links: { name: "Investor link" },
  ...overrides,
});

type QueryLog = {
  table: string;
  filters: Array<[string, ...unknown[]]>;
};

// The signed-in member's client: RLS decides what each query returns, so the
// fake answers by table and records every filter the handler applied.
const sessionClient = (options: {
  user?: boolean;
  member?: boolean;
  owner?: boolean;
  document?: { id: string; workspace_id: string; title: string } | null;
  room?: { id: string; workspace_id: string; name: string } | null;
  feedbackPages?: FeedbackRow[][];
  roomFiles?: Array<{ id: string; title: string }>;
}) => {
  const queries: QueryLog[] = [];
  const rpcs: Array<{ name: string; args: unknown }> = [];
  const pages = [...(options.feedbackPages ?? [])];

  const builder = (table: string) => {
    const log: QueryLog = { table, filters: [] };
    queries.push(log);
    const result = () => {
      if (table === "documents" && log.filters.some(([op]) => op === "in")) {
        return { data: options.roomFiles ?? [], error: null };
      }
      if (table === "documents") {
        return { data: options.document ?? null, error: null };
      }
      if (table === "data_rooms") {
        return { data: options.room ?? null, error: null };
      }
      if (table === "feedback") {
        return { data: pages.shift() ?? [], error: null };
      }
      throw new Error(`unexpected table ${table}`);
    };
    const chain: Record<string, unknown> = {};
    for (const op of ["select", "eq", "in", "order", "limit", "or"]) {
      chain[op] = (...args: unknown[]) => {
        log.filters.push([op, ...args]);
        return chain;
      };
    }
    chain.maybeSingle = async () => result();
    chain.then = (
      resolve: (value: unknown) => unknown,
      reject: (reason: unknown) => unknown,
    ) => Promise.resolve(result()).then(resolve, reject);
    return chain;
  };

  const client = {
    auth: {
      getUser: async () => ({
        data: { user: options.user === false ? null : { id: USER_ID } },
      }),
    },
    rpc: async (name: string, args: unknown) => {
      rpcs.push({ name, args });
      if (name === "is_workspace_member") {
        return { data: options.member ?? true, error: null };
      }
      if (name === "has_workspace_role") {
        return { data: options.owner ?? false, error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    },
    from: (table: string) => builder(table),
  };
  return {
    deps: {
      createSupabaseServerClient: async () =>
        client as unknown as SupabaseClient<Database>,
    },
    queries,
    rpcs,
  };
};

const documentFixture = {
  id: DOCUMENT_ID,
  workspace_id: WORKSPACE_ID,
  title: "Q3 Investor Update",
};

const listUrl = (params: Record<string, string>) =>
  `http://localhost/api/analytics/feedback?${new URLSearchParams(params)}`;
const exportUrl = (params: Record<string, string>) =>
  `http://localhost/api/analytics/export/feedback?${new URLSearchParams(params)}`;

test("a member sees a document's feedback, newest first, 25 at a time", async () => {
  const { handleFeedbackListRequest, decodeFeedbackCursor } = await list;
  const firstPage = Array.from({ length: 26 }, (_, index) =>
    row(index + 1, index === 0 ? { viewer_email: "jamie@example.com" } : {}),
  );
  firstPage[1] = row(2, { link_id: null, links: null });
  const { deps, queries } = sessionClient({
    document: documentFixture,
    feedbackPages: [firstPage],
  });

  const response = await handleFeedbackListRequest(
    new Request(listUrl({ resourceType: "document", resourceId: DOCUMENT_ID })),
    deps,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = (await response.json()) as {
    items: Array<Record<string, unknown>>;
    nextCursor: string | null;
  };

  assert.equal(body.items.length, 25);
  assert.deepEqual(body.items[0], {
    id: firstPage[0]!.id,
    message: "Feedback 1",
    senderEmail: "jamie@example.com",
    linkName: "Investor link",
    fileName: "Q3 Investor Update",
    createdAt: firstPage[0]!.created_at,
  });
  assert.equal(body.items[1]?.linkName, "Deleted link");
  assert.equal(body.items[1]?.senderEmail, null);
  assert.deepEqual(decodeFeedbackCursor(body.nextCursor ?? ""), {
    createdAt: firstPage[24]!.created_at,
    id: firstPage[24]!.id,
  });

  const feedbackQuery = queries.find((query) => query.table === "feedback");
  assert.ok(feedbackQuery);
  assert.deepEqual(
    feedbackQuery.filters.filter(([op]) => op === "eq"),
    [
      ["eq", "resource_type", "document"],
      ["eq", "resource_id", DOCUMENT_ID],
    ],
  );
  assert.deepEqual(
    feedbackQuery.filters.filter(([op]) => op === "limit"),
    [["limit", 26]],
  );
});

test("the next page starts after the cursor; a forged cursor is refused", async () => {
  const { handleFeedbackListRequest, encodeFeedbackCursor } = await list;
  const cursor = encodeFeedbackCursor({
    createdAt: "2026-12-13T10:35:00.123456+00:00",
    id: "70000000-0000-4000-8000-000000000025",
  });
  const { deps, queries } = sessionClient({
    document: documentFixture,
    feedbackPages: [[row(26)]],
  });

  const response = await handleFeedbackListRequest(
    new Request(
      listUrl({ resourceType: "document", resourceId: DOCUMENT_ID, cursor }),
    ),
    deps,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { nextCursor: string | null };
  assert.equal(body.nextCursor, null);
  const keyset = queries
    .find((query) => query.table === "feedback")
    ?.filters.find(([op]) => op === "or");
  assert.deepEqual(keyset, [
    "or",
    'created_at.lt."2026-12-13T10:35:00.123456+00:00",and(created_at.eq."2026-12-13T10:35:00.123456+00:00",id.lt.70000000-0000-4000-8000-000000000025)',
  ]);

  for (const forged of [
    "not-a-cursor",
    Buffer.from(JSON.stringify({ c: "2026-12-13),id.gt.(0", i: "x" })).toString(
      "base64url",
    ),
    Buffer.from(
      JSON.stringify({
        c: "2026-12-13T10:35:00Z",
        i: "70000000-0000-4000-8000-000000000025,id.gt.0",
      }),
    ).toString("base64url"),
  ]) {
    const refused = await handleFeedbackListRequest(
      new Request(
        listUrl({
          resourceType: "document",
          resourceId: DOCUMENT_ID,
          cursor: forged,
        }),
      ),
      sessionClient({ document: documentFixture }).deps,
    );
    assert.equal(refused.status, 400, forged);
  }
});

// Review round 1 (F5): a room's feedback is matched by the room it belongs
// to (public.feedback_data_room_id), not by an inner join on its links, so
// feedback whose link was deleted (link_id set to null) stays listed.
const assertRoomFeedbackQuery = (queries: QueryLog[]) => {
  const feedbackQueries = queries.filter((query) => query.table === "feedback");
  assert.ok(feedbackQueries.length > 0);
  for (const feedbackQuery of feedbackQueries) {
    assert.deepEqual(
      feedbackQuery.filters.filter(([op]) => op === "eq"),
      [["eq", "feedback_data_room_id", ROOM_ID]],
    );
    const select = String(
      feedbackQuery.filters.find(([op]) => op === "select")?.[1],
    );
    assert.match(select, /, links\(name\)$/);
    assert.doesNotMatch(select, /!inner/);
  }
};

test("a room lists feedback from its links, naming each file", async () => {
  const { handleFeedbackListRequest } = await list;
  const { deps, queries } = sessionClient({
    room: { id: ROOM_ID, workspace_id: WORKSPACE_ID, name: "Series A Room" },
    feedbackPages: [
      [
        row(1, { resource_id: ROOM_FILE_ID, links: { name: "Room link" } }),
        row(2, {
          resource_type: "data_room",
          resource_id: ROOM_ID,
          links: { name: "Room link" },
        }),
        row(3, { resource_id: ROOM_FILE_ID, link_id: null, links: null }),
      ],
    ],
    roomFiles: [{ id: ROOM_FILE_ID, title: "Cap table.xlsx" }],
  });

  const response = await handleFeedbackListRequest(
    new Request(listUrl({ resourceType: "data_room", resourceId: ROOM_ID })),
    deps,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    items: Array<{ fileName: string | null; linkName: string }>;
  };
  assert.deepEqual(
    body.items.map((item) => [item.linkName, item.fileName]),
    [
      ["Room link", "Cap table.xlsx"],
      ["Room link", null],
      ["Deleted link", "Cap table.xlsx"],
    ],
  );
  assertRoomFeedbackQuery(queries);
});

test("a room's export keeps feedback whose link was deleted", async () => {
  const { handleFeedbackExportRequest } = await list;
  const { deps, queries } = sessionClient({
    owner: true,
    room: { id: ROOM_ID, workspace_id: WORKSPACE_ID, name: "Series A Room" },
    feedbackPages: [
      [
        row(1, { resource_id: ROOM_FILE_ID, links: { name: "Room link" } }),
        row(2, { resource_id: ROOM_FILE_ID, link_id: null, links: null }),
        row(3, {
          resource_type: "data_room",
          resource_id: ROOM_ID,
          link_id: null,
          links: null,
        }),
      ],
    ],
    roomFiles: [{ id: ROOM_FILE_ID, title: "Cap table.xlsx" }],
  });

  const response = await handleFeedbackExportRequest(
    new Request(exportUrl({ resourceType: "data_room", resourceId: ROOM_ID })),
    deps,
  );
  assert.equal(response.status, 200);
  const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Buffer.from(await response.arrayBuffer()),
  );
  assert.equal(
    csv,
    [
      '\uFEFF"created_at","sender_email","link_name","file_name","message"',
      '"2026-12-13T10:58:00.123456+00:00","","Room link","Cap table.xlsx","Feedback 1"',
      '"2026-12-13T10:57:00.123456+00:00","","Deleted link","Cap table.xlsx","Feedback 2"',
      '"2026-12-13T10:56:00.123456+00:00","","Deleted link","","Feedback 3"',
      "",
    ].join("\n"),
  );
  assertRoomFeedbackQuery(queries);
});

test("the list needs a signed-in member who can see the resource", async () => {
  const { handleFeedbackListRequest } = await list;
  const request = () =>
    new Request(listUrl({ resourceType: "document", resourceId: DOCUMENT_ID }));

  assert.equal(
    (
      await handleFeedbackListRequest(
        request(),
        sessionClient({ user: false, document: documentFixture }).deps,
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await handleFeedbackListRequest(
        request(),
        sessionClient({ document: null }).deps,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await handleFeedbackListRequest(
        request(),
        sessionClient({ member: false, document: documentFixture }).deps,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await handleFeedbackListRequest(
        new Request(
          listUrl({ resourceType: "folder", resourceId: DOCUMENT_ID }),
        ),
        sessionClient({ document: documentFixture }).deps,
      )
    ).status,
    400,
  );
});

test("only the owner exports, and a formula in the CSV reads as text", async () => {
  const { handleFeedbackExportRequest } = await list;
  const request = () =>
    new Request(
      exportUrl({ resourceType: "document", resourceId: DOCUMENT_ID }),
    );

  const member = sessionClient({
    owner: false,
    document: documentFixture,
    feedbackPages: [[row(1)]],
  });
  const refused = await handleFeedbackExportRequest(request(), member.deps);
  assert.equal(refused.status, 403);
  assert.equal(
    member.queries.some((query) => query.table === "feedback"),
    false,
    "a member's export reads no feedback",
  );
  assert.deepEqual(
    member.rpcs.find((call) => call.name === "has_workspace_role")?.args,
    { ws: WORKSPACE_ID, roles: ["owner"] },
  );

  const owner = sessionClient({
    owner: true,
    document: documentFixture,
    feedbackPages: [
      [
        row(1, {
          submission: { message: "=1+1" },
          viewer_email: "jamie@example.com",
        }),
        row(2, { submission: { message: 'Line one\nsaid "hi", then left' } }),
      ],
    ],
  });
  const response = await handleFeedbackExportRequest(request(), owner.deps);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(
    response.headers.get("content-disposition"),
    'attachment; filename="feedback-Q3 Investor Update.csv"',
  );
  // Read the bytes: text() would drop the byte-order mark.
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  assert.equal(
    csv,
    [
      '\uFEFF"created_at","sender_email","link_name","file_name","message"',
      `"2026-12-13T10:58:00.123456+00:00","jamie@example.com","Investor link","Q3 Investor Update","'=1+1"`,
      `"2026-12-13T10:57:00.123456+00:00","","Investor link","Q3 Investor Update","Line one\nsaid ""hi"", then left"`,
      "",
    ].join("\n"),
  );
});

test("an export over the size limit is refused, not cut short", async () => {
  const { handleFeedbackExportRequest, FEEDBACK_EXPORT_MAX_ROWS } = await list;
  assert.equal(FEEDBACK_EXPORT_MAX_ROWS, 5_000);

  const big = "x".repeat(5_000);
  const tooManyBytes = sessionClient({
    owner: true,
    document: documentFixture,
    feedbackPages: [
      Array.from({ length: 900 }, (_, index) =>
        row(index + 1, { submission: { message: big } }),
      ),
    ],
  });
  const bytesResponse = await handleFeedbackExportRequest(
    new Request(
      exportUrl({ resourceType: "document", resourceId: DOCUMENT_ID }),
    ),
    tooManyBytes.deps,
  );
  assert.equal(bytesResponse.status, 413);
  assert.equal(
    ((await bytesResponse.json()) as { code: string }).code,
    "EXPORT_TOO_LARGE",
  );

  const page = Array.from({ length: 1_000 }, (_, index) => row(index + 1));
  const tooManyRows = sessionClient({
    owner: true,
    document: documentFixture,
    feedbackPages: [page, page, page, page, page, [row(1)]],
  });
  const rowsResponse = await handleFeedbackExportRequest(
    new Request(
      exportUrl({ resourceType: "document", resourceId: DOCUMENT_ID }),
    ),
    tooManyRows.deps,
  );
  assert.equal(rowsResponse.status, 413);
});
