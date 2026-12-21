import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import type { Database } from "../../src/types/generated/supabase";
import { verifyPublicDataRoomEmail } from "./helpers/bigRoom";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  insertNdaTemplate,
  revokeLink,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), bug B7: the subscription and language steps of
// `nda/sign`, on a workspace of its own so no other test's workspace loses
// its subscription. A workspace without an active subscription answers
// 404 NOT_FOUND, as `resolve` does, and stores or sends nothing; the same
// request signs once the subscription is back. A refusal carries the link's
// language. Runs on either access path (PUBLIC_LINK_ACCESS_DECISION).

const MODE = process.env.PUBLIC_LINK_ACCESS_DECISION ?? "shared";
const SIGNATURE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Service = ReturnType<typeof createClient<Database>>;
let service: Service | null = null;
const db = (): Service => {
  if (service) return service;
  const env = getE2EEnv();
  service = createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  return service;
};

const must = async <T>(
  label: string,
  query: PromiseLike<{ data: T | null; error: { message: string } | null }>,
): Promise<T> => {
  const { data, error } = await query;
  if (error) throw new Error(`${label}: ${error.message}`);
  return data as T;
};

const makePdf = async (label: string): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([612, 792]).drawText(label, { x: 60, y: 700, font, size: 18 });
  return pdf.save();
};

const sign = async (
  request: APIRequestContext,
  target: { linkId: string; documentId?: string; dataRoomId?: string },
) => {
  const res = await request.post("/api/public/links/nda/sign", {
    data: {
      ...target,
      fullName: "Ground Floor Signer",
      signature: SIGNATURE_PNG,
    },
    maxRedirects: 0,
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const code = typeof body.code === "string" ? ` ${body.code}` : "";
  const language =
    typeof body.public_language === "string"
      ? ` (${body.public_language})`
      : "";
  return `${res.status()}${code}${language}`;
};

const signatureRows = async (linkId: string) =>
  (
    await must(
      "signatures",
      db().from("nda_signatures").select("id").eq("link_id", linkId),
    )
  ).length;

const ndaEmailsTo = async (to: string) => {
  const base = getE2EEnv().MAILPIT_BASE_URL.replace(/\/+$/g, "");
  const list = (await (
    await fetch(`${base}/api/v1/messages?limit=500`)
  ).json()) as {
    messages?: { To?: { Address?: string }[]; Attachments?: number }[];
  };
  return (list.messages ?? []).filter(
    (message) =>
      (message.Attachments ?? 0) > 0 &&
      message.To?.some((t) => t.Address?.toLowerCase() === to.toLowerCase()),
  ).length;
};

test.describe(`Ground floor: nda/sign's subscription and language steps (B7, ${MODE}) @ground-floor`, () => {
  test("a workspace without an active subscription: 404, nothing stored or sent; signing works once it is back", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const setup = await browser.newContext();
    let workspaceId: string;
    let ownerId: string;
    try {
      const workspace = await provisionCoreWorkspace(await setup.newPage());
      workspaceId = workspace.workspaceId;
      ownerId = await getAuthUserIdByEmail(workspace.email);
    } finally {
      await setup.close();
    }
    const pdfPath = `${workspaceId}/b7-subscription/${randomUUID()}.pdf`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: pdfPath },
      await makePdf("B7 subscription"),
    );
    const template = await insertNdaTemplate({ workspaceId, userId: ownerId });
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: uniqueName("B7 subscription document"),
      storagePath: pdfPath,
    });
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("B7 subscription room"),
    });
    const ndaLink = (patch: Record<string, unknown>) =>
      insertLink({
        workspace_id: workspaceId,
        created_by: ownerId,
        name: uniqueName("B7 subscription link"),
        apply_watermark: false,
        email_verification: true,
        nda_gate: true,
        nda_template_id: template.id,
        nda_template_snapshot_html: template.body_html,
        ...patch,
      });
    const docLink = await ndaLink({ document_id: document.id });
    const roomLink = await ndaLink({ data_room_id: room.id });
    // Set to French after the viewer verifies (the code email is then in
    // French, and the shared helper reads the English subject).
    const frenchLink = await ndaLink({ document_id: document.id });
    const docTarget = { linkId: docLink.id, documentId: document.id };
    const roomTarget = { linkId: roomLink.id, dataRoomId: room.id };
    const results: Record<string, string> = {};

    // Verified viewers first, while the workspace is subscribed, so the
    // refusals below cannot come from a missing email cookie.
    const docEmail = uniqueEmail("b7-subscription-doc");
    const roomEmail = uniqueEmail("b7-subscription-room");
    const frenchEmail = uniqueEmail("b7-subscription-fr");
    const docViewer = await browser.newContext();
    const roomViewer = await browser.newContext();
    const frenchViewer = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: docViewer.request,
        linkId: docLink.id,
        documentId: document.id,
        email: docEmail,
      });
      await verifyPublicDataRoomEmail({
        request: roomViewer.request,
        linkId: roomLink.id,
        dataRoomId: room.id,
        email: roomEmail,
      });
      await verifyPublicDocumentEmail({
        request: frenchViewer.request,
        linkId: frenchLink.id,
        documentId: document.id,
        email: frenchEmail,
      });

      // The language step: a refusal answers in the link's language.
      await must(
        "french",
        db()
          .from("links")
          .update({ public_language_override: "fr" })
          .eq("id", frenchLink.id)
          .select("id"),
      );
      await revokeLink(frenchLink.id);
      results["revoked link set to French"] = await sign(frenchViewer.request, {
        linkId: frenchLink.id,
        documentId: document.id,
      });

      const subscription = await must<{
        status: Database["public"]["Tables"]["workspace_subscriptions"]["Row"]["status"];
      }>(
        "subscription",
        db()
          .from("workspace_subscriptions")
          .select("status")
          .eq("workspace_id", workspaceId)
          .single(),
      );
      const statusBefore = subscription?.status;
      if (!statusBefore) throw new Error("the workspace has no subscription");
      results["subscription before"] = statusBefore;
      await must(
        "cancel",
        db()
          .from("workspace_subscriptions")
          .update({ status: "canceled" })
          .eq("workspace_id", workspaceId)
          .select("status"),
      );
      results["document link, no subscription"] = await sign(
        docViewer.request,
        docTarget,
      );
      results["room link, no subscription"] = await sign(
        roomViewer.request,
        roomTarget,
      );
      const refusedRows = [
        await signatureRows(docLink.id),
        await signatureRows(roomLink.id),
        await signatureRows(frenchLink.id),
      ];
      results["signatures after the refusals"] = refusedRows.join(",");

      // Positive control: the same requests sign once the subscription is back.
      await must(
        "restore",
        db()
          .from("workspace_subscriptions")
          .update({ status: statusBefore })
          .eq("workspace_id", workspaceId)
          .select("status"),
      );
      results["document link, subscription back"] = await sign(
        docViewer.request,
        docTarget,
      );
      results["room link, subscription back"] = await sign(
        roomViewer.request,
        roomTarget,
      );
    } finally {
      await docViewer.close();
      await roomViewer.close();
      await frenchViewer.close();
    }
    await expect
      .poll(
        async () =>
          (await ndaEmailsTo(docEmail)) + (await ndaEmailsTo(roomEmail)),
        { timeout: 60_000 },
      )
      .toBe(2);
    results["NDA emails to the refused French viewer"] = String(
      await ndaEmailsTo(frenchEmail),
    );
    console.log(
      `[fact] B7 subscription and language (${MODE}): ${JSON.stringify(results)}`,
    );

    expect(results["subscription before"]).toBe("active");
    expect(results["revoked link set to French"]).toBe("410 REVOKED (fr)");
    expect(results["document link, no subscription"]).toMatch(/^404 NOT_FOUND/);
    expect(results["room link, no subscription"]).toMatch(/^404 NOT_FOUND/);
    expect(results["signatures after the refusals"]).toBe("0,0,0");
    expect(results["document link, subscription back"]).toBe("200");
    expect(results["room link, subscription back"]).toBe("200");
    expect(results["NDA emails to the refused French viewer"]).toBe("0");
  });
});
