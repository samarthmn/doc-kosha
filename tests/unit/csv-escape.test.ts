import assert from "node:assert/strict";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/types/generated/supabase";

const WORKSPACE_ID = "10000000-0000-4000-8000-000000000001";
const DOCUMENT_ID = "20000000-0000-4000-8000-000000000001";
const LINK_A = "30000000-0000-4000-8000-000000000001";
const LINK_B = "30000000-0000-4000-8000-000000000002";
const LINK_GONE = "30000000-0000-4000-8000-000000000003";

// A query builder that answers every chain with one result, awaited or not.
const answer = (result: { data: unknown; error: unknown }) => {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in"]) {
    builder[method] = () => builder;
  }
  builder.maybeSingle = async () => result;
  builder.then = (
    resolve: (value: unknown) => unknown,
    reject: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return builder;
};

const viewerInsightsClient = () =>
  ({
    auth: {
      getUser: async () => ({
        data: { user: { id: "40000000-0000-4000-8000-000000000001" } },
      }),
    },
    rpc: async (name: string) => {
      if (name === "is_workspace_member" || name === "has_workspace_role") {
        return { data: true, error: null };
      }
      if (name === "get_document_viewer_insights_export_v2") {
        return {
          data: [
            {
              viewer_email: "=1+1",
              viewer_key: "  +SUM(A1)",
              view_count: 3,
              download_count: 0,
              total_time_ms: 61_499,
              last_seen_at: "2026-12-01T10:00:00.000Z",
              link_id: LINK_A,
              content_path: 'deck "final"\r\nv2, signed',
            },
            {
              viewer_email: "\t@team",
              viewer_key: "anon-1",
              view_count: 1,
              download_count: 2,
              total_time_ms: 500,
              last_seen_at: "2026-12-02T08:30:00.000Z",
              link_id: LINK_B,
              content_path: "",
            },
            {
              viewer_email: null,
              viewer_key: "-2",
              view_count: 0,
              download_count: 0,
              total_time_ms: 0,
              last_seen_at: null,
              link_id: LINK_GONE,
              content_path: null,
            },
          ],
          error: null,
        };
      }
      throw new Error(`unexpected rpc ${name}`);
    },
    from: (table: string) => {
      if (table === "documents") {
        return answer({
          data: { id: DOCUMENT_ID, workspace_id: WORKSPACE_ID },
          error: null,
        });
      }
      if (table === "links") {
        return answer({
          data: [
            { id: LINK_A, name: "Investor link" },
            { id: LINK_B, name: '＝HYPERLINK("http://x")' },
          ],
          error: null,
        });
      }
      throw new Error(`unexpected table ${table}`);
    },
  }) as unknown as SupabaseClient<Database>;

// The export's exact bytes before it moved to src/lib/csv.ts. Every cell is
// quoted and kept on one line; a leading =, +, - or @ (after NFKC and leading
// whitespace) gets a ' in front.
const EXPECTED_VIEWER_INSIGHTS_CSV = [
  '"viewer_email","viewer_key","views","downloads","total_time_seconds","last_seen_at","link_id","link_name","document_id","content_path"',
  `"'=1+1","'+SUM(A1)","3","0","61","2026-12-01T10:00:00.000Z","${LINK_A}","Investor link","${DOCUMENT_ID}","deck ""final"" v2, signed"`,
  `"'@team","anon-1","1","2","1","2026-12-02T08:30:00.000Z","${LINK_B}","'=HYPERLINK(""http://x"")","${DOCUMENT_ID}",""`,
  `"","'-2","0","0","0","","${LINK_GONE}","${LINK_GONE}","${DOCUMENT_ID}",""`,
  "",
].join("\n");

test("the viewer-insights export writes the same CSV as before", async () => {
  const { handleViewerInsightsExportRequest } =
    await import("@/modules/advanced-analytics/server/routes/viewerInsightsExport");
  const response = await handleViewerInsightsExportRequest(
    new Request("http://localhost/api/analytics/export/viewer-insights", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        documentId: DOCUMENT_ID,
        linkIds: [LINK_A, LINK_B, LINK_GONE],
        filenameHint: "Q3 deck / final",
      }),
    }),
    { createSupabaseServerClient: async () => viewerInsightsClient() },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(
    response.headers.get("content-disposition"),
    'attachment; filename="Q3 deck final.csv"',
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), EXPECTED_VIEWER_INSIGHTS_CSV);
});

test("a cell that starts like a formula gets a leading quote mark", async () => {
  const { escapeCsvCell } = await import("@/lib/csv");

  assert.equal(escapeCsvCell("=1+1"), `"'=1+1"`);
  assert.equal(escapeCsvCell("+1"), `"'+1"`);
  assert.equal(escapeCsvCell("-1"), `"'-1"`);
  assert.equal(escapeCsvCell("@SUM(A1)"), `"'@SUM(A1)"`);
  assert.equal(escapeCsvCell("\tcmd"), `"'\tcmd"`);
  assert.equal(escapeCsvCell("\r=cmd"), `"'\r=cmd"`);
  assert.equal(escapeCsvCell("\nhello"), `"'\nhello"`);
  assert.equal(escapeCsvCell("  =1+1"), `"'  =1+1"`);
  // Fullwidth and small forms become = + - @ under NFKC; the text itself is
  // kept as written.
  assert.equal(escapeCsvCell("＝1+1"), `"'＝1+1"`);
  assert.equal(escapeCsvCell("﹢1"), `"'﹢1"`);
  assert.equal(escapeCsvCell("＠team"), `"'＠team"`);
});

test("quotes are doubled and every cell is quoted, line breaks included", async () => {
  const { escapeCsvCell } = await import("@/lib/csv");

  assert.equal(escapeCsvCell('say "hi"'), `"say ""hi"""`);
  assert.equal(escapeCsvCell("a, b"), `"a, b"`);
  assert.equal(escapeCsvCell("line 1\nline 2"), `"line 1\nline 2"`);
  assert.equal(escapeCsvCell("line 1\r\nline 2"), `"line 1\r\nline 2"`);
  assert.equal(escapeCsvCell("plain text"), `"plain text"`);
  assert.equal(escapeCsvCell("x²"), `"x²"`);
  assert.equal(escapeCsvCell("1+1="), `"1+1="`);
});

test("cells that are not text are written plainly", async () => {
  const { escapeCsvCell } = await import("@/lib/csv");

  assert.equal(escapeCsvCell(null), `""`);
  assert.equal(escapeCsvCell(undefined), `""`);
  assert.equal(escapeCsvCell(42), `"42"`);
  // A real number is a value, not a formula.
  assert.equal(escapeCsvCell(-5), `"-5"`);
  assert.equal(escapeCsvCell(BigInt(10)), `"10"`);
  assert.equal(escapeCsvCell(true), `"true"`);
  assert.equal(
    escapeCsvCell(new Date("2026-12-13T09:30:00.000Z")),
    `"2026-12-13T09:30:00.000Z"`,
  );
  assert.equal(escapeCsvCell(new Date("not a date")), `""`);
  assert.equal(escapeCsvCell({ note: "=x" }), `"{""note"":""=x""}"`);
});

test("toCsv joins quoted cells with commas and rows with line feeds", async () => {
  const { toCsv } = await import("@/lib/csv");

  assert.equal(
    toCsv([
      ["created_at", "message"],
      ["2026-12-13", "=1+1"],
      [null, "a, b"],
    ]),
    `"created_at","message"\n"2026-12-13","'=1+1"\n"","a, b"\n`,
  );
  assert.equal(toCsv([]), "");
});
