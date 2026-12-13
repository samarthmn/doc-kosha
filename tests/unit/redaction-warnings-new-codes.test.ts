import assert from "node:assert/strict";
import test from "node:test";
import { REDACTION_WARNING_CODES } from "@/lib/redactionWarnings";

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

// The eight codes the engine's redaction report adds for removed document
// data. Each arrives once per report, with kind "document" and page 0.
const DOCUMENT_DATA_CODES = [
  "document_info_removed",
  "xmp_metadata_removed",
  "attachments_removed",
  "bookmarks_removed",
  "named_destinations_removed",
  "page_labels_removed",
  "thumbnails_removed",
  "piece_info_removed",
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
    // Informational: the studio's gate is for over_redaction only.
    assert.deepEqual(result.warningCodes, [], code);
    assert.equal(reports.length, 0, code);
  }
});

test("all eight codes alone report nothing", async () => {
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

test("all eight codes with an over-redaction warning keep the gate and report only over_redaction", async () => {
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

test("all eight codes with an unknown code report only other", async () => {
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

test("the client allowlist still gates only over_redaction", () => {
  assert.deepEqual([...REDACTION_WARNING_CODES], ["over_redaction"]);
});
