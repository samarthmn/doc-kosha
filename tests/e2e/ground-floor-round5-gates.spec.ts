import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import type { PublicLanguage } from "../../src/modules/public-links/types";
import type { Database } from "../../src/types/generated/supabase";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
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
import { getNewestMailpitMessageId, waitForOtpCode } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), fix round 5, the owner's decisions 2 and 3.
// 2: a revoked or expired link sends no email code and checks none
//    (`OTP_LINK_AVAILABILITY=refuse`, the default). With `allow` a code is
//    sent again, and opening and signing there are still refused.
// 3: a document link with both a password and an NDA asks for the email
//    code, then the password, then the signature; `nda/sign` refuses a
//    missing or wrong password (no signature, no signed NDA email)
//    (`NDA_PASSWORD_ORDER=password_first`, the default). With `nda_first`
//    the NDA comes before the password again and the document still opens
//    only after the password. NDA-only and password-only links do not change.
// Runs on either access path (PUBLIC_LINK_ACCESS_DECISION=shared or legacy)
// and with either value of each switch; the expectations follow the server's
// switches, which the run passes to this process too.

const MODE = process.env.PUBLIC_LINK_ACCESS_DECISION ?? "shared";
const OTP_REFUSES = process.env.OTP_LINK_AVAILABILITY !== "allow";
const PASSWORD_FIRST = process.env.NDA_PASSWORD_ORDER !== "nda_first";
const SWITCHES = `${MODE}, OTP ${OTP_REFUSES ? "refuse" : "allow"}, ${PASSWORD_FIRST ? "password_first" : "nda_first"}`;
const PASSWORD = "ground-floor-r5";
const en = getPublicMessages("en");
const hashPassword = async (value: string) =>
  (await import("bcryptjs")).default.hash(value, 10);
const SIGNATURE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const OWNER_SCRIPT_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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

const makePdf = async (label: string): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([612, 792]).drawText(label, { x: 60, y: 700, font, size: 18 });
  return pdf.save();
};

type Answer = { status: number; code?: string; body: Record<string, unknown> };
const post = async (
  request: APIRequestContext,
  url: string,
  data: object,
): Promise<Answer> => {
  const res = await request.post(url, { data, maxRedirects: 0 });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return {
    status: res.status(),
    code: typeof body.code === "string" ? body.code : undefined,
    body,
  };
};
const said = (answer: Answer) => `${answer.status} ${answer.code ?? ""}`.trim();

const mailpit = (urlPath: string) =>
  `${getE2EEnv().MAILPIT_BASE_URL.replace(/\/+$/g, "")}${urlPath}`;
type MailpitListed = {
  ID: string;
  Subject?: string;
  To?: { Address?: string }[];
  Attachments?: number;
};
const mailTo = async (to: string): Promise<MailpitListed[]> => {
  const list = (await (
    await fetch(mailpit("/api/v1/messages?limit=500"))
  ).json()) as { messages?: MailpitListed[] };
  return (list.messages ?? []).filter((message) =>
    message.To?.some((t) => t.Address?.toLowerCase() === to.toLowerCase()),
  );
};
const codeEmailsTo = async (to: string) =>
  (await mailTo(to)).filter((m) => m.Subject?.includes("Verification Code"))
    .length;
const ndaEmailsTo = async (to: string) =>
  (await mailTo(to)).filter((m) => (m.Attachments ?? 0) > 0).length;

test.describe(`Ground floor: round 5 code requests and password before NDA (${SWITCHES}) @ground-floor`, () => {
  let workspaceId: string;
  let ownerId: string;
  let pdfPath: string;
  let templateId: string;
  let templateHtml: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const workspace = await provisionCoreWorkspace(page);
      workspaceId = workspace.workspaceId;
      ownerId = await getAuthUserIdByEmail(workspace.email);
      pdfPath = `${workspaceId}/r5/${randomUUID()}.pdf`;
      await putTestObject(
        { logicalBucket: STORAGE_BUCKET_NAME, path: pdfPath },
        await makePdf("Round 5 document"),
      );
      const template = await insertNdaTemplate({
        workspaceId,
        userId: ownerId,
      });
      templateId = template.id;
      templateHtml = template.body_html;
    } finally {
      await context.close();
    }
  });

  const newDocument = (label: string) =>
    insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: uniqueName(label),
      storagePath: pdfPath,
    });

  const documentLink = (
    documentId: string,
    patch: Partial<Database["public"]["Tables"]["links"]["Insert"]> = {},
  ) =>
    insertLink({
      workspace_id: workspaceId,
      created_by: ownerId,
      document_id: documentId,
      name: uniqueName("Round 5 link"),
      apply_watermark: false,
      email_verification: true,
      ...patch,
    });
  const ndaPatch = () => ({
    nda_gate: true,
    nda_template_id: templateId,
    nda_template_snapshot_html: templateHtml,
  });

  const setLink = async (
    linkId: string,
    patch: Database["public"]["Tables"]["links"]["Update"],
  ) => {
    const { error } = await db().from("links").update(patch).eq("id", linkId);
    if (error) throw new Error(error.message);
  };

  const otp = (
    request: APIRequestContext,
    action: "send" | "verify",
    target: { linkId: string; documentId: string },
    email: string,
    code?: string,
  ) =>
    post(request, "/api/public/links/otp", {
      action,
      ...target,
      email,
      ...(code ? { code } : {}),
    });
  const resolve = (
    request: APIRequestContext,
    target: { linkId: string; documentId: string },
    password?: string,
  ) =>
    post(request, "/api/public/links/resolve", {
      ...target,
      ...(password === undefined ? {} : { password }),
    });
  const sign = (
    request: APIRequestContext,
    target: { linkId: string; documentId: string },
    extra: Record<string, unknown> = {},
  ) =>
    post(request, "/api/public/links/nda/sign", {
      ...target,
      fullName: "Round Five Signer",
      signature: SIGNATURE_PNG,
      ...extra,
    });
  const signatureRows = async (linkId: string) =>
    (await db().from("nda_signatures").select("id").eq("link_id", linkId)).data
      ?.length ?? 0;

  /**
   * Mail is delivered in order: once a code mail to `marker` sent after the
   * refused requests has arrived, any mail those requests sent is there too.
   */
  const mailSettled = async (request: APIRequestContext) => {
    const document = await newDocument("Round 5 mail marker");
    const live = await documentLink(document.id);
    const marker = uniqueEmail("r5-marker");
    const sent = await otp(
      request,
      "send",
      { linkId: live.id, documentId: document.id },
      marker,
    );
    expect(sent.status).toBe(200);
    await expect.poll(() => codeEmailsTo(marker), { timeout: 30_000 }).toBe(1);
  };

  test("item 2: a code is not sent or checked on a revoked or expired link; a code asked for earlier is refused; an extended link sends again", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const document = await newDocument("Round 5 code");
    const target = (linkId: string) => ({ linkId, documentId: document.id });
    const results: Record<string, string> = {};
    const context = await browser.newContext();
    try {
      // Revoked before the request.
      const revoked = await documentLink(document.id, ndaPatch());
      await revokeLink(revoked.id);
      const revokedEmail = uniqueEmail("r5-revoked");
      const revokedSend = await otp(
        context.request,
        "send",
        target(revoked.id),
        revokedEmail,
      );
      const revokedCheck = await otp(
        context.request,
        "verify",
        target(revoked.id),
        revokedEmail,
        "123456",
      );
      results["revoked: send"] = said(revokedSend);
      results["revoked: check"] = said(revokedCheck);

      // Expired before the request.
      const expired = await documentLink(document.id, {
        expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      });
      const expiredEmail = uniqueEmail("r5-expired");
      const expiredSend = await otp(
        context.request,
        "send",
        target(expired.id),
        expiredEmail,
      );
      const expiredCheck = await otp(
        context.request,
        "verify",
        target(expired.id),
        expiredEmail,
        "123456",
      );
      results["expired: send"] = said(expiredSend);
      results["expired: check"] = said(expiredCheck);

      // A code asked for before the revoke, entered after it.
      const early = await documentLink(document.id, ndaPatch());
      const earlyEmail = uniqueEmail("r5-early");
      const baseline = await getNewestMailpitMessageId({
        to: earlyEmail,
        subjectIncludes: "Verification Code",
      });
      const earlySince = Date.now();
      const earlySend = await otp(
        context.request,
        "send",
        target(early.id),
        earlyEmail,
      );
      expect(earlySend.status, "a live link sends a code").toBe(200);
      const earlyCode = await waitForOtpCode({
        to: earlyEmail,
        sinceMs: earlySince,
        subjectIncludes: "Verification Code",
        baselineMessageId: baseline,
      });
      await revokeLink(early.id);
      const earlyCheck = await otp(
        context.request,
        "verify",
        target(early.id),
        earlyEmail,
        earlyCode,
      );
      const earlyOpen = await resolve(context.request, target(early.id));
      const earlySign = await sign(context.request, target(early.id));
      results["code asked before the revoke: check"] = said(earlyCheck);
      results["code asked before the revoke: open"] = said(earlyOpen);
      results["code asked before the revoke: sign"] = said(earlySign);

      // Expired, then extended.
      const extended = await documentLink(document.id, {
        expires_at: new Date(Date.now() - 3_600_000).toISOString(),
      });
      const extendedEmail = uniqueEmail("r5-extended");
      const beforeExtend = await otp(
        context.request,
        "send",
        target(extended.id),
        extendedEmail,
      );
      await setLink(extended.id, {
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
      const afterExtend = await otp(
        context.request,
        "send",
        target(extended.id),
        extendedEmail,
      );
      results["expired then extended: send before"] = said(beforeExtend);
      results["expired then extended: send after"] = said(afterExtend);

      await mailSettled(context.request);
      const mails = {
        revoked: await codeEmailsTo(revokedEmail),
        expired: await codeEmailsTo(expiredEmail),
        early: await codeEmailsTo(earlyEmail),
        extended: await codeEmailsTo(extendedEmail),
      };
      const signatures = await signatureRows(early.id);
      console.log(
        `[fact] item 2 (${SWITCHES}): ${JSON.stringify(results)}; code emails ${JSON.stringify(mails)}; signatures on the revoked link ${signatures}`,
      );

      if (OTP_REFUSES) {
        expect([revokedSend.status, revokedSend.code]).toEqual([
          410,
          "REVOKED",
        ]);
        expect([revokedCheck.status, revokedCheck.code]).toEqual([
          410,
          "REVOKED",
        ]);
        expect([expiredSend.status, expiredSend.code]).toEqual([
          410,
          "EXPIRED",
        ]);
        expect([expiredCheck.status, expiredCheck.code]).toEqual([
          410,
          "EXPIRED",
        ]);
        expect(
          [earlyCheck.status, earlyCheck.code],
          "a code asked for before the revoke is refused",
        ).toEqual([410, "REVOKED"]);
        expect([beforeExtend.status, beforeExtend.code]).toEqual([
          410,
          "EXPIRED",
        ]);
        expect(mails.revoked, "no code is sent").toBe(0);
        expect(mails.expired, "no code is sent").toBe(0);
        expect(mails.extended, "only the extended link sent one").toBe(1);
      } else {
        // The earlier behaviour: codes are sent and checked again.
        expect(revokedSend.status).toBe(200);
        expect(expiredSend.status).toBe(200);
        expect(earlyCheck.status, "the code checks").toBe(200);
        expect(beforeExtend.status).toBe(200);
        expect(mails.revoked).toBe(1);
        expect(mails.expired).toBe(1);
        expect(mails.extended).toBe(2);
      }
      // Both values: opening and signing on a revoked link stay refused.
      // Refused at the first step that applies: the email step when the
      // code was refused, the revocation once the email is verified.
      // (With `allow` the verified viewer of this NDA link is told "NDA
      // signature required" before "revoked": the existing step order, a
      // follow-up from the earlier handoff. Either way nothing opens.)
      expect(earlyOpen.status, "opening a revoked link").not.toBe(200);
      expect(earlySign.status, "signing on a revoked link").toBe(410);
      expect(signatures).toBe(0);
      expect(mails.early, "the one code asked for while live").toBe(1);
      expect(afterExtend.status, "an extended link sends a code").toBe(200);
    } finally {
      await context.close();
    }
  });

  test("item 2: a spent open-once link: a room keeps letting its own browser in and sends it a code; a document link opens no more and sends none", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    // Room control. A browser that spent an open-once room link still opens
    // the room's documents with its access cookie, so it still gets a code.
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Round 5 open once room"),
    });
    const roomDocument = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: uniqueName("Round 5 open once room file"),
      storagePath: pdfPath,
      dataRoomId: room.id,
    });
    const roomLink = await insertLink({
      workspace_id: workspaceId,
      created_by: ownerId,
      data_room_id: room.id,
      name: uniqueName("Round 5 open once room link"),
      apply_watermark: false,
      email_verification: true,
      open_once: true,
    });
    // Document link.
    const document = await newDocument("Round 5 open once");
    const link = await documentLink(document.id, { open_once: true });
    const target = { linkId: link.id, documentId: document.id };
    const email = uniqueEmail("r5-once");
    const roomEmail = uniqueEmail("r5-once-room");
    const viewer = await browser.newContext();
    const roomViewer = await browser.newContext();
    const other = await browser.newContext();
    try {
      await verifyPublicDataRoomEmail({
        request: roomViewer.request,
        linkId: roomLink.id,
        dataRoomId: room.id,
        email: roomEmail,
      });
      const roomOpened = await post(
        roomViewer.request,
        "/api/public/links/resolve",
        { linkId: roomLink.id, dataRoomId: room.id },
      );
      expect(roomOpened.status, JSON.stringify(roomOpened.body)).toBe(200);
      const roomFile = {
        linkId: roomLink.id,
        dataRoomId: room.id,
        documentId: roomDocument.id,
      };
      const roomFileOpened = await post(
        roomViewer.request,
        "/api/public/links/resolve",
        roomFile,
      );
      const { data: roomSpent } = await db()
        .from("links")
        .select("revoked_at")
        .eq("id", roomLink.id)
        .single();
      const roomFileAgain = await post(
        roomViewer.request,
        "/api/public/links/resolve",
        roomFile,
      );
      const roomSend = await post(roomViewer.request, "/api/public/links/otp", {
        action: "send",
        linkId: roomLink.id,
        dataRoomId: room.id,
        email: roomEmail,
      });

      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: link.id,
        documentId: document.id,
        email,
      });
      const opened = await resolve(viewer.request, target);
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const { data: spent } = await db()
        .from("links")
        .select("revoked_at")
        .eq("id", link.id)
        .single();
      const again = await resolve(viewer.request, target);
      const sendWithCookie = await otp(viewer.request, "send", target, email);
      const otherEmail = uniqueEmail("r5-once-other");
      const sendWithout = await otp(other.request, "send", target, otherEmail);
      await mailSettled(viewer.request);
      const mails = {
        room: await codeEmailsTo(roomEmail),
        viewer: await codeEmailsTo(email),
        other: await codeEmailsTo(otherEmail),
      };
      console.log(
        `[fact] item 2 open once (${SWITCHES}): room link spent ${Boolean(roomSpent?.revoked_at)}, its browser opens a room file ${said(roomFileOpened)} then ${said(roomFileAgain)}, asks for a code ${said(roomSend)}; document link spent ${Boolean(spent?.revoked_at)}, its browser opens it again ${said(again)}, asks for a code ${said(sendWithCookie)}; another browser asks for a code ${said(sendWithout)}; code emails ${JSON.stringify(mails)}`,
      );
      // The room: the spent link's own browser is let back in.
      expect(roomSpent?.revoked_at, "the room link is spent").toEqual(
        expect.any(String),
      );
      expect(roomFileAgain.status, "its cookie still opens a room file").toBe(
        200,
      );
      expect(roomSend.status, "so it still gets a code").toBe(200);
      expect(mails.room).toBe(2);
      // The document link: spent, it opens for nobody.
      expect(spent?.revoked_at, "the document link is spent").toEqual(
        expect.any(String),
      );
      expect([again.status, again.code], "it does not open again").toEqual([
        410,
        "REVOKED",
      ]);
      if (OTP_REFUSES) {
        expect(
          [sendWithCookie.status, sendWithCookie.code],
          "a revoked link that opens for nobody sends no code",
        ).toEqual([410, "REVOKED"]);
        expect(mails.viewer, "only the first code").toBe(1);
        expect([sendWithout.status, sendWithout.code]).toEqual([
          410,
          "REVOKED",
        ]);
        expect(mails.other).toBe(0);
      } else {
        expect(sendWithCookie.status).toBe(200);
        expect(sendWithout.status).toBe(200);
        expect(mails.other).toBe(1);
      }
    } finally {
      await viewer.close();
      await roomViewer.close();
      await other.close();
    }
  });

  test("item 2 rollback: on a revoked or expired link without an NDA, a document link answers after its password and a room link at once", async ({
    browser,
  }) => {
    // The owner test script (doc-kosha-private 625fc7b) says that under
    // OTP_LINK_AVAILABILITY=allow such a link still answers revoked or
    // expired: a document link after the password, if it has one; a room
    // link at once. Only `allow` lets the viewer verify the email first.
    test.skip(OTP_REFUSES, "OTP_LINK_AVAILABILITY=refuse refuses the code");
    test.setTimeout(240_000);
    const passwordHash = await hashPassword(PASSWORD);
    const past = () => new Date(Date.now() - 3_600_000).toISOString();
    const results: Record<string, string> = {};
    const context = await browser.newContext();
    try {
      for (const ending of ["revoked", "expired"] as const) {
        const code = ending === "revoked" ? "REVOKED" : "EXPIRED";

        // Document link: email code, password, then the answer.
        const document = await newDocument(`Round 5 ${ending} password`);
        const link = await documentLink(document.id, {
          password_hash: passwordHash,
          ...(ending === "expired" ? { expires_at: past() } : {}),
        });
        if (ending === "revoked") await revokeLink(link.id);
        const target = { linkId: link.id, documentId: document.id };
        await verifyPublicDocumentEmail({
          request: context.request,
          linkId: link.id,
          documentId: document.id,
          email: uniqueEmail(`r5-${ending}-pw`),
        });
        const noPassword = await resolve(context.request, target);
        const wrongPassword = await resolve(context.request, target, "wrong");
        const rightPassword = await resolve(context.request, target, PASSWORD);
        results[`document ${ending}: no password`] = said(noPassword);
        results[`document ${ending}: wrong password`] = said(wrongPassword);
        results[`document ${ending}: right password`] = said(rightPassword);
        expect(
          [noPassword.status, noPassword.code],
          `document ${ending}: the password comes first`,
        ).toEqual([401, "PASSWORD_REQUIRED"]);
        expect([wrongPassword.status, wrongPassword.code]).toEqual([
          401,
          "BAD_PASSWORD",
        ]);
        expect(
          [rightPassword.status, rightPassword.code],
          `document ${ending}: after the password it answers ${code}`,
        ).toEqual([410, code]);

        // Room link: the answer comes at once, before the password.
        const room = await insertDataRoom({
          workspaceId,
          userId: ownerId,
          name: uniqueName(`Round 5 ${ending} room`),
        });
        const roomLink = await insertLink({
          workspace_id: workspaceId,
          created_by: ownerId,
          data_room_id: room.id,
          name: uniqueName(`Round 5 ${ending} room link`),
          apply_watermark: false,
          email_verification: true,
          password_hash: passwordHash,
          ...(ending === "expired" ? { expires_at: past() } : {}),
        });
        if (ending === "revoked") await revokeLink(roomLink.id);
        const roomTarget = { linkId: roomLink.id, dataRoomId: room.id };
        const roomFresh = await post(
          context.request,
          "/api/public/links/resolve",
          roomTarget,
        );
        await verifyPublicDataRoomEmail({
          request: context.request,
          linkId: roomLink.id,
          dataRoomId: room.id,
          email: uniqueEmail(`r5-${ending}-room`),
        });
        const roomVerified = await post(
          context.request,
          "/api/public/links/resolve",
          roomTarget,
        );
        results[`room ${ending}: before the email`] = said(roomFresh);
        results[`room ${ending}: verified, no password`] = said(roomVerified);
        expect(
          [roomFresh.status, roomFresh.code],
          `room ${ending}: answers at once`,
        ).toEqual([410, code]);
        expect(
          [roomVerified.status, roomVerified.code],
          `room ${ending}: no password is asked`,
        ).toEqual([410, code]);
      }
      console.log(
        `[fact] item 2 rollback order (${SWITCHES}): ${JSON.stringify(results)}`,
      );
    } finally {
      await context.close();
    }
  });

  test("item 2: what the viewer sees at the code step on a revoked or expired link, in each language", async ({
    browser,
  }) => {
    test.skip(!OTP_REFUSES, "OTP_LINK_AVAILABILITY=allow sends the code");
    test.setTimeout(300_000);
    const document = await newDocument("Round 5 code screen");
    const languages: PublicLanguage[] = ["en", "fr", "es", "de"];
    const facts: string[] = [];
    for (const language of languages) {
      const m = getPublicMessages(language);
      for (const step of ["send, revoked", "send, expired", "check, revoked"]) {
        const link = await documentLink(document.id, {
          public_language_override: language,
        });
        const context = await browser.newContext();
        try {
          await seedDeniedAnalyticsConsentCookie(context);
          const page = await context.newPage();
          await page.goto(`/d/${document.id}/${link.id}`);
          const emailInput = page.locator('input[type="email"]').first();
          await expect(emailInput).toBeVisible({ timeout: 30_000 });
          const email = uniqueEmail("r5-screen");
          await emailInput.fill(email);
          if (step.startsWith("check")) {
            await page
              .getByRole("button", { name: m.common.sendCode, exact: true })
              .click();
            await expect(
              page.locator('input[autocomplete="one-time-code"]').first(),
            ).toBeVisible({ timeout: 30_000 });
            await revokeLink(link.id);
            await page
              .locator('input[autocomplete="one-time-code"]')
              .first()
              .fill("123456");
            const answer = page.waitForResponse((res) =>
              res.url().includes("/api/public/links/otp"),
            );
            await page
              .getByRole("button", { name: m.common.verify, exact: true })
              .click();
            expect((await answer).status()).toBe(410);
          } else {
            await (step.endsWith("revoked")
              ? revokeLink(link.id)
              : setLink(link.id, {
                  expires_at: new Date(Date.now() - 60_000).toISOString(),
                }));
            const answer = page.waitForResponse((res) =>
              res.url().includes("/api/public/links/otp"),
            );
            await page
              .getByRole("button", { name: m.common.sendCode, exact: true })
              .click();
            expect((await answer).status()).toBe(410);
          }
          const candidates = [
            "Link revoked",
            "Link expired",
            m.common.failedToSendCode,
            m.common.verificationFailed,
            m.common.invalidOrExpiredCode,
          ];
          let shown = "";
          await expect
            .poll(
              async () => {
                for (const text of candidates) {
                  if (
                    await page
                      .getByText(text, { exact: true })
                      .first()
                      .isVisible()
                      .catch(() => false)
                  ) {
                    shown = text;
                    return true;
                  }
                }
                return false;
              },
              { timeout: 15_000 },
            )
            .toBe(true);
          await page.screenshot({
            path: test
              .info()
              .outputPath(
                `code-step-${language}-${step.replace(/\W+/g, "-")}.png`,
              ),
          });
          facts.push(`${language} ${step}: "${shown}"`);
          if (language === "en") {
            expect(shown).toBe(
              step.endsWith("expired") ? "Link expired" : "Link revoked",
            );
          } else {
            expect(shown).toBe(
              step.startsWith("check")
                ? m.common.verificationFailed
                : m.common.failedToSendCode,
            );
          }
        } finally {
          await context.close();
        }
      }
    }
    console.log(
      `[fact] item 2 code step on screen (${SWITCHES}): ${facts.join("; ")}`,
    );
  });

  test("item 3: on a document link with a password and an NDA, signing needs the password; nothing is stored or sent without it", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const document = await newDocument("Round 5 order API");
    const link = await documentLink(document.id, {
      ...ndaPatch(),
      password_hash: await hashPassword(PASSWORD),
    });
    const target = { linkId: link.id, documentId: document.id };
    const email = uniqueEmail("r5-order");
    const context = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: context.request,
        ...target,
        email,
      });
      const results: Record<string, string> = {};
      const step = async (label: string, answer: Promise<Answer>) => {
        const value = await answer;
        results[label] = said(value);
        return value;
      };
      const openNoPassword = await step(
        "open, no password",
        resolve(context.request, target),
      );
      if (PASSWORD_FIRST) {
        const openWrong = await step(
          "open, wrong password",
          resolve(context.request, target, "wrong-one"),
        );
        const signNoPassword = await step(
          "sign, no password",
          sign(context.request, target),
        );
        const signWrong = await step(
          "sign, wrong password",
          sign(context.request, target, { password: "wrong-one" }),
        );
        const refused = await signatureRows(link.id);
        const openRight = await step(
          "open, right password",
          resolve(context.request, target, PASSWORD),
        );
        const signRight = await step(
          "sign, right password",
          sign(context.request, target, { password: PASSWORD }),
        );
        const openAfter = await step(
          "open after signing, right password",
          resolve(context.request, target, PASSWORD),
        );
        await expect
          .poll(() => ndaEmailsTo(email), { timeout: 60_000 })
          .toBeGreaterThan(0);
        console.log(
          `[fact] item 3 API (${SWITCHES}): ${JSON.stringify(results)}; signatures before the right password ${refused}, after ${await signatureRows(link.id)}; signed NDA emails ${await ndaEmailsTo(email)}`,
        );
        expect(openNoPassword.code, "the password comes first").toBe(
          "PASSWORD_REQUIRED",
        );
        expect(openWrong.code).toBe("BAD_PASSWORD");
        expect([signNoPassword.status, signNoPassword.code]).toEqual([
          401,
          "PASSWORD_REQUIRED",
        ]);
        expect([signWrong.status, signWrong.code]).toEqual([
          401,
          "BAD_PASSWORD",
        ]);
        expect(refused, "nothing stored without the password").toBe(0);
        expect(openRight.code, "then the NDA").toBe("NDA_SIGN_REQUIRED");
        expect(signRight.status).toBe(200);
        expect(openAfter.status, "the document opens").toBe(200);
      } else {
        // The earlier order: the NDA first, then the password. The
        // document still opens only after the password.
        const signNoPassword = await step(
          "sign, no password",
          sign(context.request, target),
        );
        const openSignedNoPassword = await step(
          "open after signing, no password",
          resolve(context.request, target),
        );
        const openSignedWrong = await step(
          "open after signing, wrong password",
          resolve(context.request, target, "wrong-one"),
        );
        const openSignedRight = await step(
          "open after signing, right password",
          resolve(context.request, target, PASSWORD),
        );
        await expect
          .poll(() => ndaEmailsTo(email), { timeout: 60_000 })
          .toBeGreaterThan(0);
        console.log(
          `[fact] item 3 API (${SWITCHES}): ${JSON.stringify(results)}; signatures ${await signatureRows(link.id)}; signed NDA emails ${await ndaEmailsTo(email)}`,
        );
        expect(openNoPassword.code, "the NDA comes first").toBe(
          "NDA_SIGN_REQUIRED",
        );
        expect(signNoPassword.status).toBe(200);
        expect(openSignedNoPassword.code, "then the password").toBe(
          "PASSWORD_REQUIRED",
        );
        expect(openSignedWrong.code).toBe("BAD_PASSWORD");
        expect(openSignedRight.status, "the document opens").toBe(200);
      }
      expect(await signatureRows(link.id), "one signature").toBe(1);
      expect(await ndaEmailsTo(email), "one signed NDA email").toBe(1);
    } finally {
      await context.close();
    }
  });

  test("item 3: a direct nda/sign with no password or a wrong one from a fresh viewer stores nothing and sends nothing", async ({
    browser,
  }) => {
    test.skip(!PASSWORD_FIRST, "NDA_PASSWORD_ORDER=nda_first signs first");
    test.setTimeout(120_000);
    const document = await newDocument("Round 5 direct sign");
    const link = await documentLink(document.id, {
      ...ndaPatch(),
      password_hash: await hashPassword(PASSWORD),
    });
    const target = { linkId: link.id, documentId: document.id };
    const emails = [uniqueEmail("r5-direct-a"), uniqueEmail("r5-direct-b")];
    const answers: string[] = [];
    for (const [index, email] of emails.entries()) {
      const context = await browser.newContext();
      try {
        await verifyPublicDocumentEmail({
          request: context.request,
          ...target,
          email,
        });
        // The body of the owner script's console request (section 6),
        // with its 1-pixel PNG.
        const answer = await sign(context.request, target, {
          fullName: "Test Viewer",
          signature: OWNER_SCRIPT_PNG,
          ...(index === 0 ? {} : { password: "wrong" }),
        });
        answers.push(said(answer));
        expect(answer.status).toBe(401);
      } finally {
        await context.close();
      }
    }
    const marker = await browser.newContext();
    try {
      await mailSettled(marker.request);
    } finally {
      await marker.close();
    }
    const counts = {
      signatures: await signatureRows(link.id),
      ndaEmails:
        (await ndaEmailsTo(emails[0])) + (await ndaEmailsTo(emails[1])),
    };
    console.log(
      `[fact] item 3 direct nda/sign (${SWITCHES}): no password ${answers[0]}, wrong password ${answers[1]}; ${JSON.stringify(counts)}`,
    );
    expect(answers).toEqual(["401 PASSWORD_REQUIRED", "401 BAD_PASSWORD"]);
    expect(counts).toEqual({ signatures: 0, ndaEmails: 0 });
  });

  // The viewer walks the gates the page shows, in order, and records them.
  type Step = "email" | "code" | "password" | "NDA" | "document";
  const passwordInput = (page: Page) =>
    page
      .getByPlaceholder(en.document.enterPasswordPlaceholder, { exact: true })
      .or(page.getByLabel(en.common.accessPasswordLabel, { exact: true }))
      .first();
  const currentStep = async (page: Page): Promise<Step | "sign" | null> => {
    const visible = (locator: ReturnType<Page["locator"]>) =>
      locator.isVisible().catch(() => false);
    if (await visible(page.locator('[data-dk-pdf-state="ready"]')))
      return "document";
    if (
      await visible(
        page
          .getByRole("button", { name: en.nda.acceptAndSign, exact: true })
          .first(),
      )
    )
      return "sign";
    if (
      await visible(
        page.getByRole("heading", { name: en.nda.introTitle, exact: true }),
      )
    )
      return "NDA";
    if (await visible(passwordInput(page))) return "password";
    if (
      await visible(page.locator('input[autocomplete="one-time-code"]').first())
    )
      return "code";
    if (await visible(page.locator('input[type="email"]').first()))
      return "email";
    return null;
  };

  const walkViewer = async (
    page: Page,
    options: {
      email: string;
      password?: string;
      /** Stop when this step shows, before acting on it. */
      stopAt?: Step;
      linkId: string;
    },
  ): Promise<Step[]> => {
    const steps: Step[] = [];
    let codeSince = 0;
    let baseline: string | null = null;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const step = await currentStep(page);
      if (step === null) {
        await page.waitForTimeout(250);
        continue;
      }
      const named: Step = step === "sign" ? "NDA" : step;
      if (steps.at(-1) !== named) steps.push(named);
      if (named === options.stopAt) return steps;
      if (step === "document") return steps;
      if (step === "email") {
        baseline = await getNewestMailpitMessageId({
          to: options.email,
          subjectIncludes: "Verification Code",
        });
        codeSince = Date.now();
        await page.locator('input[type="email"]').first().fill(options.email);
        await page
          .getByRole("button", { name: en.common.sendCode, exact: true })
          .click();
        await expect(
          page.locator('input[autocomplete="one-time-code"]').first(),
        ).toBeVisible({ timeout: 30_000 });
      } else if (step === "code") {
        const code = await waitForOtpCode({
          to: options.email,
          sinceMs: codeSince,
          subjectIncludes: "Verification Code",
          baselineMessageId: baseline,
        });
        await page
          .locator('input[autocomplete="one-time-code"]')
          .first()
          .fill(code);
        await page
          .getByRole("button", { name: en.common.verify, exact: true })
          .click();
        await expect(
          page.locator('input[autocomplete="one-time-code"]').first(),
        ).toBeHidden({ timeout: 30_000 });
      } else if (step === "password") {
        await passwordInput(page).fill(options.password ?? "");
        await page
          .getByRole("button", { name: en.document.unlock, exact: true })
          .click();
        await expect(passwordInput(page)).toBeHidden({ timeout: 30_000 });
      } else if (step === "NDA") {
        await page
          .getByRole("button", { name: en.common.continue, exact: true })
          .click();
        await expect(
          page.getByRole("heading", { name: en.nda.introTitle, exact: true }),
        ).toBeHidden({ timeout: 30_000 });
      } else if (step === "sign") {
        const before = await signatureRows(options.linkId);
        await page
          .getByRole("button", { name: en.nda.typeSignature, exact: true })
          .click();
        await page.locator("#nda-full-name").fill("Round Five Signer");
        await page
          .getByRole("button", { name: en.nda.acceptAndSign, exact: true })
          .click();
        await expect
          .poll(() => signatureRows(options.linkId), { timeout: 30_000 })
          .toBe(before + 1);
      }
    }
    throw new Error(
      `the viewer did not finish; steps so far: ${steps.join(", ")}`,
    );
  };

  const openViewer = async (browser: Browser, url: string) => {
    const context = await browser.newContext();
    await seedDeniedAnalyticsConsentCookie(context);
    const page = await context.newPage();
    await page.goto(url);
    return { context, page };
  };

  test("item 3: in the viewer, a document link with a password and an NDA asks for the email code, then the password, then the NDA, then opens", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const document = await newDocument("Round 5 order viewer");
    const link = await documentLink(document.id, {
      ...ndaPatch(),
      password_hash: await hashPassword(PASSWORD),
    });
    const email = uniqueEmail("r5-viewer");
    const { context, page } = await openViewer(
      browser,
      `/d/${document.id}/${link.id}`,
    );
    try {
      const first = await walkViewer(page, {
        email,
        password: PASSWORD,
        stopAt: "NDA",
        linkId: link.id,
      });
      // The NDA preview: the real document name only once the password is
      // accepted (the script's section 6 and its rollback line).
      await page
        .getByRole("button", { name: en.common.continue, exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: en.nda.acceptAndSign, exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      const preview = (await page.locator("body").innerText()).replace(
        /\s+/g,
        " ",
      );
      const namesDocument = preview.includes(document.title);
      const rest = await walkViewer(page, {
        email,
        password: PASSWORD,
        linkId: link.id,
      });
      const steps = [...first, ...rest.filter((step) => step !== "NDA")];
      console.log(
        `[fact] item 3 viewer order (${SWITCHES}): ${steps.join(" → ")}; the NDA preview names the document: ${namesDocument}`,
      );
      expect(steps).toEqual(
        PASSWORD_FIRST
          ? ["email", "code", "password", "NDA", "document"]
          : ["email", "code", "NDA", "password", "document"],
      );
      // The legacy path never names the document before signing (the
      // script's rollback section); the shared path names it once the
      // password is accepted, and never before it.
      expect(
        namesDocument,
        PASSWORD_FIRST && MODE !== "legacy"
          ? "the real name after the password"
          : "the placeholder before signing",
      ).toBe(PASSWORD_FIRST && MODE !== "legacy");
      expect(await signatureRows(link.id)).toBe(1);
    } finally {
      await context.close();
    }
  });

  test("item 3: in the viewer, a wrong password is refused before the NDA, and a page reload at the NDA step asks for the password again", async ({
    browser,
  }) => {
    test.skip(
      !PASSWORD_FIRST,
      "NDA_PASSWORD_ORDER=nda_first asks the NDA first",
    );
    test.setTimeout(240_000);
    const document = await newDocument("Round 5 reload");
    const link = await documentLink(document.id, {
      ...ndaPatch(),
      password_hash: await hashPassword(PASSWORD),
    });
    const email = uniqueEmail("r5-reload");
    const { context, page } = await openViewer(
      browser,
      `/d/${document.id}/${link.id}`,
    );
    try {
      expect(
        await walkViewer(page, { email, stopAt: "password", linkId: link.id }),
      ).toEqual(["email", "code", "password"]);
      await passwordInput(page).fill("wrong-one");
      await page
        .getByRole("button", { name: en.document.unlock, exact: true })
        .click();
      await expect(
        page.getByText(en.common.incorrectPassword).first(),
      ).toBeVisible({ timeout: 30_000 });
      const wrongStillPassword = await currentStep(page);
      await passwordInput(page).fill(PASSWORD);
      await page
        .getByRole("button", { name: en.document.unlock, exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: en.nda.introTitle, exact: true }),
      ).toBeVisible({ timeout: 30_000 });

      // Reload at the NDA step.
      await page.reload();
      let afterReload: string | null = null;
      await expect
        .poll(
          async () => {
            afterReload = await currentStep(page);
            return afterReload;
          },
          { timeout: 30_000 },
        )
        .not.toBeNull();
      await page.screenshot({
        path: test.info().outputPath("reload-at-nda-step.png"),
      });
      const rest = await walkViewer(page, {
        email,
        password: PASSWORD,
        linkId: link.id,
      });
      console.log(
        `[fact] item 3 viewer (${SWITCHES}): wrong password → "${en.common.incorrectPassword}", still at ${wrongStillPassword}; reload at the NDA step shows: ${afterReload}; then ${rest.join(" → ")}`,
      );
      expect(wrongStillPassword).toBe("password");
      expect(afterReload, "the document does not open on a reload").not.toBe(
        "document",
      );
      expect(rest.at(-1)).toBe("document");
      expect(await signatureRows(link.id)).toBe(1);
    } finally {
      await context.close();
    }
  });

  test("item 3 (reviewer note): the password changed while the viewer is at the signing step", async ({
    browser,
  }) => {
    test.skip(
      !PASSWORD_FIRST,
      "NDA_PASSWORD_ORDER=nda_first asks the NDA first",
    );
    test.setTimeout(180_000);
    // Recorded for the owner (Codex round 5 finding): the viewer keeps the
    // accepted password in memory and sends it again when signing.
    const document = await newDocument("Round 5 changed password");
    const link = await documentLink(document.id, {
      ...ndaPatch(),
      password_hash: await hashPassword(PASSWORD),
    });
    const email = uniqueEmail("r5-changed");
    const { context, page } = await openViewer(
      browser,
      `/d/${document.id}/${link.id}`,
    );
    try {
      await walkViewer(page, {
        email,
        password: PASSWORD,
        stopAt: "NDA",
        linkId: link.id,
      });
      await page
        .getByRole("button", { name: en.common.continue, exact: true })
        .click();
      const acceptButton = page.getByRole("button", {
        name: en.nda.acceptAndSign,
        exact: true,
      });
      await expect(acceptButton).toBeVisible({ timeout: 30_000 });
      await setLink(link.id, { password_hash: await hashPassword("changed") });
      await page
        .getByRole("button", { name: en.nda.typeSignature, exact: true })
        .click();
      await page.locator("#nda-full-name").fill("Round Five Signer");
      const tries: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const answer = page.waitForResponse((res) =>
          res.url().includes("/api/public/links/nda/sign"),
        );
        await acceptButton.click();
        const res = await answer;
        const body = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        await expect(acceptButton).toBeEnabled({ timeout: 30_000 });
        tries.push(`${res.status()} ${body.code ?? ""}`.trim());
      }
      const stepAfter = await currentStep(page);
      await page.screenshot({
        path: test.info().outputPath("changed-password-at-signing.png"),
      });
      await page.reload();
      let afterReload: string | null = null;
      await expect
        .poll(
          async () => {
            afterReload = await currentStep(page);
            return afterReload;
          },
          { timeout: 30_000 },
        )
        .not.toBeNull();
      console.log(
        `[fact] item 3 password changed at signing (${SWITCHES}): two sign attempts ${tries.join(", ")}; the page then shows ${stepAfter}; after a reload ${afterReload}; signatures ${await signatureRows(link.id)}`,
      );
      expect(tries.every((t) => t.startsWith("401"))).toBe(true);
      expect(await signatureRows(link.id)).toBe(0);
    } finally {
      await context.close();
    }
  });

  test("item 3 unchanged: an NDA-only link asks for the email code, then the NDA, then opens; it signs with no password", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const document = await newDocument("Round 5 NDA only");
    const link = await documentLink(document.id, ndaPatch());
    const { context, page } = await openViewer(
      browser,
      `/d/${document.id}/${link.id}`,
    );
    try {
      const steps = await walkViewer(page, {
        email: uniqueEmail("r5-nda-only"),
        linkId: link.id,
      });
      console.log(
        `[fact] item 3 NDA-only viewer (${SWITCHES}): ${steps.join(" → ")}`,
      );
      expect(steps).toEqual(["email", "code", "NDA", "document"]);
      expect(await signatureRows(link.id)).toBe(1);
    } finally {
      await context.close();
    }
    // The API: a verified viewer signs with no password and opens.
    const api = await browser.newContext();
    try {
      const email = uniqueEmail("r5-nda-only-api");
      const target = { linkId: link.id, documentId: document.id };
      await verifyPublicDocumentEmail({
        request: api.request,
        ...target,
        email,
      });
      const before = await resolve(api.request, target);
      const signed = await sign(api.request, target);
      const after = await resolve(api.request, target);
      console.log(
        `[fact] item 3 NDA-only API (${SWITCHES}): open ${said(before)}, sign ${said(signed)}, open ${said(after)}`,
      );
      expect(before.code).toBe("NDA_SIGN_REQUIRED");
      expect(signed.status).toBe(200);
      expect(after.status).toBe(200);
    } finally {
      await api.close();
    }
  });

  test("item 3 unchanged: a password-only link asks for the email code, then the password, then opens", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const document = await newDocument("Round 5 password only");
    const link = await documentLink(document.id, {
      password_hash: await hashPassword(PASSWORD),
    });
    const { context, page } = await openViewer(
      browser,
      `/d/${document.id}/${link.id}`,
    );
    try {
      const steps = await walkViewer(page, {
        email: uniqueEmail("r5-password-only"),
        password: PASSWORD,
        linkId: link.id,
      });
      console.log(
        `[fact] item 3 password-only viewer (${SWITCHES}): ${steps.join(" → ")}`,
      );
      expect(steps).toEqual(["email", "code", "password", "document"]);
    } finally {
      await context.close();
    }
  });

  test("item 2 (owner script, section 6): two tabs of one browser on a spent open-once document link; the second tab gets no code", async ({
    browser,
  }) => {
    // The owner test script's hand check (doc-kosha-private edc9616):
    // open the link in two tabs, both on the email screen; verify and open
    // in the first tab, which spends the link; ask for a code in the second.
    test.setTimeout(300_000);
    const facts: string[] = [];
    for (const language of ["en", "fr", "es", "de"] as PublicLanguage[]) {
      const m = getPublicMessages(language);
      const document = await newDocument(`Round 6 two tabs ${language}`);
      const link = await documentLink(document.id, {
        open_once: true,
        public_language_override: language,
      });
      const url = `/d/${document.id}/${link.id}`;
      const email = uniqueEmail(`r6-tabs-${language}`);
      const context = await browser.newContext();
      try {
        await seedDeniedAnalyticsConsentCookie(context);
        const first = await context.newPage();
        const second = await context.newPage();
        await first.goto(url);
        await second.goto(url);
        for (const tab of [first, second]) {
          await expect(tab.locator('input[type="email"]').first()).toBeVisible({
            timeout: 30_000,
          });
        }
        // First tab: verify the email and open the document.
        if (language === "en") {
          const steps = await walkViewer(first, { email, linkId: link.id });
          expect(steps.at(-1), "the first tab opens the document").toBe(
            "document",
          );
        } else {
          // The same browser's cookie jar, as the first tab would use it.
          // The code email is in the link's language.
          const target = { linkId: link.id, documentId: document.id };
          const baseline = await getNewestMailpitMessageId({
            to: email,
            subjectIncludes: m.emails.linkOtpSubject,
          });
          const since = Date.now();
          const sent = await otp(context.request, "send", target, email);
          expect(sent.status, JSON.stringify(sent.body)).toBe(200);
          const code = await waitForOtpCode({
            to: email,
            sinceMs: since,
            subjectIncludes: m.emails.linkOtpSubject,
            baselineMessageId: baseline,
          });
          const verified = await otp(
            context.request,
            "verify",
            target,
            email,
            code,
          );
          expect(verified.status, JSON.stringify(verified.body)).toBe(200);
          const opened = await resolve(context.request, target);
          expect(opened.status, JSON.stringify(opened.body)).toBe(200);
        }
        const { data: spent } = await db()
          .from("links")
          .select("revoked_at")
          .eq("id", link.id)
          .single();
        expect(spent?.revoked_at, "the link is spent").toEqual(
          expect.any(String),
        );
        const codesTo = async () =>
          (await mailTo(email)).filter((mail) =>
            mail.Subject?.includes(m.emails.linkOtpSubject),
          ).length;
        const codesBefore = await codesTo();
        expect(codesBefore, "the first tab's code").toBe(1);

        // Second tab: ask for a code.
        await second.locator('input[type="email"]').first().fill(email);
        const answer = second.waitForResponse((res) =>
          res.url().includes("/api/public/links/otp"),
        );
        await second
          .getByRole("button", { name: m.common.sendCode, exact: true })
          .click();
        const status = (await answer).status();
        const expected = OTP_REFUSES
          ? language === "en"
            ? "Link revoked"
            : m.common.failedToSendCode
          : null;
        if (expected) {
          await expect(
            second.getByText(expected, { exact: true }).first(),
          ).toBeVisible({ timeout: 15_000 });
        } else {
          await expect(
            second.locator('input[autocomplete="one-time-code"]').first(),
          ).toBeVisible({ timeout: 30_000 });
        }
        await second.screenshot({
          path: test.info().outputPath(`two-tabs-${language}.png`),
        });
        await mailSettled(context.request);
        const codesAfter = await codesTo();
        facts.push(
          `${language}: second tab ${status}, shows ${expected ? `"${expected}"` : "the code field"}, code emails ${codesBefore} then ${codesAfter}`,
        );
        if (OTP_REFUSES) {
          expect(status).toBe(410);
          expect(codesAfter, "no code email from the second tab").toBe(
            codesBefore,
          );
        } else {
          expect(status).toBe(200);
          expect(codesAfter).toBe(codesBefore + 1);
        }
      } finally {
        await context.close();
      }
    }
    console.log(
      `[fact] item 2 two tabs, owner script section 6 (${SWITCHES}): ${facts.join("; ")}`,
    );
  });

  test("final check (Codex P1): an email cookie copied into the access cookie name does not let a second viewer into a spent open-once room", async ({
    browser,
  }) => {
    // The access cookie and the verified-email cookie are signed with the
    // same key and share resource and link ids. On a link without a password
    // the access check must still refuse a verified-email cookie presented
    // as the access cookie; otherwise a viewer who verified before the link
    // was spent gets in after it, and gets a code too.
    test.setTimeout(180_000);
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Final check forged cookie room"),
    });
    const roomDocument = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: uniqueName("Final check forged cookie file"),
      storagePath: pdfPath,
      dataRoomId: room.id,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      created_by: ownerId,
      data_room_id: room.id,
      name: uniqueName("Final check forged cookie link"),
      apply_watermark: false,
      email_verification: true,
      open_once: true,
    });
    const target = { linkId: link.id, dataRoomId: room.id };
    const fileTarget = { ...target, documentId: roomDocument.id };
    const first = await browser.newContext();
    const second = await browser.newContext();
    try {
      const secondEmail = uniqueEmail("final-forged-b");
      await verifyPublicDataRoomEmail({
        request: second.request,
        ...target,
        email: secondEmail,
      });
      await verifyPublicDataRoomEmail({
        request: first.request,
        ...target,
        email: uniqueEmail("final-forged-a"),
      });
      const opened = await post(
        first.request,
        "/api/public/links/resolve",
        target,
      );
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const own = await post(
        second.request,
        "/api/public/links/resolve",
        fileTarget,
      );
      expect([own.status, own.code], "the spent link refuses B").toEqual([
        410,
        "REVOKED",
      ]);

      const emailCookie = (await second.cookies()).find(
        (cookie) => cookie.name === `dk_ev_data_room_${room.id}_${link.id}`,
      );
      expect(emailCookie, "B holds its verified-email cookie").toBeTruthy();
      await second.addCookies([
        { ...emailCookie!, name: `dk_acc_data_room_${room.id}_${link.id}` },
      ]);
      const forged = await post(
        second.request,
        "/api/public/links/resolve",
        fileTarget,
      );
      const file = await second.request.get(
        `/api/public/links/file?${new URLSearchParams(fileTarget)}`,
        { maxRedirects: 0 },
      );
      const send = await post(second.request, "/api/public/links/otp", {
        action: "send",
        ...target,
        email: secondEmail,
      });
      console.log(
        `[fact] forged access cookie on a spent open-once room (${SWITCHES}): resolve ${said(forged)}, file ${file.status()}, code request ${said(send)}`,
      );
      expect(
        [forged.status, forged.code],
        "a verified-email cookie is not an access cookie",
      ).toEqual([410, "REVOKED"]);
      expect(file.status(), "the file route gives nothing").toBeGreaterThan(
        399,
      );
      if (OTP_REFUSES) {
        expect([send.status, send.code], "and no code is sent").toEqual([
          410,
          "REVOKED",
        ]);
      }
    } finally {
      await first.close();
      await second.close();
    }
  });
});
