import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  describeRedactionWarnings,
  INFORMATIONAL_REDACTION_WARNING_CODES,
  REDACTION_WARNING_CODES,
} from "@/lib/redactionWarnings";

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  SUPABASE_SERVICE_ROLE_KEY: "dummy",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
});

// The "server-only" marker throws outside a Next server build.
const nodeRequire = createRequire(import.meta.url);
const serverOnlyPath = nodeRequire.resolve("server-only");
nodeRequire.cache[serverOnlyPath] = {
  id: serverOnlyPath,
  filename: serverOnlyPath,
  loaded: true,
  exports: {},
} as unknown as NodeJS.Module;

// The codes the engine's redaction report adds for removed document data.
// Each arrives once per report, with kind "document" and page 0.
const DOCUMENT_DATA_CODES = [
  "document_info_removed",
  "xmp_metadata_removed",
  "attachments_removed",
  "bookmarks_removed",
  "named_destinations_removed",
  "page_labels_removed",
  "thumbnails_removed",
  "piece_info_removed",
  "tags_removed",
  "scripts_removed",
  "form_data_removed",
  "hidden_pages_removed",
] as const;

const sourceBytes = Uint8Array.of(1, 2, 3, 4);

const redactWith = async (
  warnings: unknown[],
  reports: Array<{
    count: number;
    codes: string[];
    otherCount: number;
    kindCounts: Record<string, number>;
  }>,
) => {
  const { redactPdf } = await import("@/server/redactionService");
  return await redactPdf(
    {
      sourcePdf: sourceBytes,
      redactions: [{ pageIndex: 0, left: 10, top: 10, width: 20, height: 20 }],
    },
    {
      now: () => 1_000,
      pageCount: async () => ({ ok: true, pageCount: 1 }),
      redact: async () => ({
        ok: true,
        pdf: new ArrayBuffer(8),
        pageCount: 1,
        warnings,
      }),
      reportWarning: (report) => reports.push(report),
    },
  );
};

test("a report with each document-data warning code is accepted and reports nothing to telemetry", async () => {
  for (const code of DOCUMENT_DATA_CODES) {
    const reports: Parameters<typeof redactWith>[1] = [];
    const result = await redactWith(
      [{ code, kind: "document", page: 0 }],
      reports,
    );
    assert.equal(result.ok, true, `${code} must not fail the redaction`);
    if (!result.ok) continue;
    // Informational: nobody is asked about it.
    assert.deepEqual(result.warningCodes, [], code);
    assert.equal(reports.length, 0, code);
  }
});

test("all document-data codes alone report nothing", async () => {
  const reports: Parameters<typeof redactWith>[1] = [];
  const result = await redactWith(
    DOCUMENT_DATA_CODES.map((code) => ({ code, kind: "document", page: 0 })),
    reports,
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.warningCodes, []);
  assert.equal(reports.length, 0);
});

test("all document-data codes with an over-redaction warning keep the gate and report only over_redaction", async () => {
  const reports: Parameters<typeof redactWith>[1] = [];
  const result = await redactWith(
    [
      { code: "over_redaction", kind: "text", page: 0 },
      ...DOCUMENT_DATA_CODES.map((code) => ({
        code,
        kind: "document",
        page: 0,
      })),
    ],
    reports,
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.warningCodes, ["over_redaction"]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].count, 1);
  assert.deepEqual(reports[0].codes, ["over_redaction"]);
  assert.equal(reports[0].otherCount, 0);
  assert.deepEqual(reports[0].kindCounts, { text: 1 });
});

test("all document-data codes with an unknown code report only other", async () => {
  const reports: Parameters<typeof redactWith>[1] = [];
  const result = await redactWith(
    [
      { code: "brand_new_warning", kind: "document", page: 0 },
      ...DOCUMENT_DATA_CODES.map((code) => ({
        code,
        kind: "document",
        page: 0,
      })),
    ],
    reports,
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.warningCodes, []);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].count, 1);
  assert.deepEqual(reports[0].codes, ["other"]);
  assert.equal(reports[0].otherCount, 1);
  assert.deepEqual(reports[0].kindCounts, { unknown: 1 });
});

test("removed text that no reader sees asks nothing and reports nothing", async () => {
  const reports: Parameters<typeof redactWith>[1] = [];
  const result = await redactWith(
    [{ code: "hidden_text_removed", kind: "text", page: 0 }],
    reports,
  );
  assert.deepEqual(result.ok && result.warningCodes, []);
  assert.equal(reports.length, 0);
  assert.deepEqual(
    [...INFORMATIONAL_REDACTION_WARNING_CODES].sort(),
    [...DOCUMENT_DATA_CODES, "hidden_text_removed"].sort(),
  );
});

test("text left under a black area and possible copies reach the browser", async () => {
  const { buildRedactionWarningsHeader } =
    await import("@/server/redactionService");
  const reports: Parameters<typeof redactWith>[1] = [];
  const result = await redactWith(
    [
      { code: "covered_text_kept", kind: "text", page: 0 },
      { code: "possible_copy_kept", kind: "annotation", page: 2 },
      { code: "possible_copy_kept", kind: "document", page: 0 },
    ],
    reports,
  );
  assert.ok(result.ok);
  assert.equal(
    buildRedactionWarningsHeader(result.warningCodes),
    "covered_text_kept,possible_copy_kept",
  );
  assert.deepEqual(reports[0].codes, [
    "covered_text_kept",
    "possible_copy_kept",
  ]);
  assert.equal(reports[0].otherCount, 0);
});

test("each question has its own words, and one question holds them all", () => {
  const each = REDACTION_WARNING_CODES.map((code) =>
    describeRedactionWarnings([code]),
  );
  assert.equal(new Set(each).size, 3);
  assert.ok(each.every((text) => text.length > 0));
  assert.equal(
    describeRedactionWarnings([...REDACTION_WARNING_CODES].reverse()),
    each.join(" "),
  );
  assert.equal(describeRedactionWarnings([]), "");
});

test("suggestions with a warning are stored only after the question", async () => {
  const { applyRedactionSuggestions } =
    await import("@/modules/documents/server/redactionSuggestions");
  const { computeVersionRef } =
    await import("@/modules/documents/server/versionRef");
  const id = (digit: string) =>
    `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
  const workspaceId = id("1");
  const documentId = id("2");
  const userId = id("3");
  const storagePath = `workspaces/${workspaceId}/folders/root/before.pdf`;
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({
      data: {
        id: documentId,
        workspace_id: workspaceId,
        data_room_id: null,
        folder_id: null,
        title: "contract.pdf",
        file_type: "pdf",
        storage_path: storagePath,
        converted_storage_path: null,
        conversion_status: "completed",
        num_pages: 1,
      },
      error: null,
    }),
  };
  let releases = 0;
  let stores = 0;
  const apply = (
    warningCodes: string[],
    warningsAccepted?: { areas: string; warnings: string[] },
  ) =>
    applyRedactionSuggestions(
      {
        workspaceId,
        userId,
        actor: { type: "member", userId },
      } as Parameters<typeof applyRedactionSuggestions>[0],
      {
        setId: id("4"),
        versionRef: computeVersionRef({ workspaceId, documentId, storagePath }),
        warningsAccepted,
      },
      {
        createServiceClient: () => ({
          from: () => query,
          rpc: async (name: string) => {
            if (name !== "claim_redaction_suggestion_apply") {
              releases += 1;
              return { data: { ok: true }, error: null };
            }
            return {
              data: {
                ok: true,
                applyToken: id("5"),
                documentId,
                dataRoomId: null,
                folderId: null,
                storagePath,
                regions: [
                  {
                    suggestionId: id("6"),
                    pageIndex: 0,
                    left: 10,
                    top: 10,
                    width: 20,
                    height: 5,
                  },
                ],
              },
              error: null,
            };
          },
        }),
        hasPermission: async () => true,
        download: async () => ({ ok: true, buffer: Uint8Array.of(1, 2, 3) }),
        redact: async () => ({
          ok: true,
          pdfBytes: new ArrayBuffer(8),
          pageCount: 1,
          warningCodes,
          overRedactions: warningCodes.includes("over_redaction")
            ? [{ pageIndex: 0, kind: "text" }]
            : [],
        }),
        provider: {
          capabilities: new Set(["page_text", "page_images"]),
          pageImages: async () => ({
            ok: true,
            pages: [
              {
                pageIndex: 0,
                failure: null,
                reason: null,
                leftOutImages: 0,
                images: [],
              },
            ],
          }),
          pageText: async () => ({
            ok: true,
            pages: [],
            regions: [{ index: 0, failure: null, glyphCount: 0, text: "" }],
          }),
        },
        // Refused, so that the test ends before the save.
        put: async () => {
          stores += 1;
          return { ok: false };
        },
        isReferenced: async () => true,
        remove: async () => ({ ok: true }),
      } as unknown as NonNullable<
        Parameters<typeof applyRedactionSuggestions>[2]
      >,
    );

  for (const codes of [
    ["covered_text_kept"],
    ["over_redaction", "possible_copy_kept"],
  ] as const) {
    releases = 0;
    const asked = await apply([...codes]);
    assert.ok(!asked.ok);
    assert.equal(asked.status, 409);
    assert.equal(asked.code, "REDACTION_WARNING");
    assert.ok(asked.message.startsWith(describeRedactionWarnings(codes)));
    assert.equal(releases, 1, "the suggestions can be applied again");
  }
  assert.equal(stores, 0);
  const question = await apply(["covered_text_kept"]);
  assert.ok(!question.ok && "areas" in question);
  await apply(["covered_text_kept"], {
    areas: question.areas ?? "",
    warnings: [...(question.warnings ?? [])],
  });
  assert.equal(stores, 1);
});
