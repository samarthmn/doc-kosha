import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { expect, test } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import {
  formatNdaDate,
  formatNdaDateTime,
} from "../../src/modules/nda/agreementText";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import type { Database } from "../../src/types/generated/supabase";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  insertNdaTemplate,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { getNewestMailpitMessageId, waitForOtpCode } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), task 18 (former DK-60): the NDA preview and the signed
// PDF emailed to the viewer agree, in all four languages, for document and
// room links. The browser runs in a time zone on the other side of a date
// boundary from UTC; two cases wait over a minute before signing. The PDF
// records the real signing time in UTC, not the preview time and not the
// browser's local time, and names follow the disclosure rule (the covered
// name is shown once the email is verified, on the shared access path).

const LANGUAGES = ["en", "fr", "de", "es"] as const;
const SIGNER = "Ground Floor Signer";
const DELAYED = new Set(["en:document", "de:room"]);
const DELAY_MS = 61_000;

const db = () => {
  const env = getE2EEnv();
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
};

/** A zone whose calendar date differs from UTC's right now. */
const boundaryZone = (): string =>
  new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Pacific/Pago_Pago";

const flat = (text: string) => text.replace(/[\s\u00a0\u202f]+/gu, " ").trim();

const mailpit = (path: string) =>
  `${getE2EEnv().MAILPIT_BASE_URL.replace(/\/+$/g, "")}${path}`;

/** The signed PDF attached to the newest NDA email to `to`, as text. */
const signedPdfText = async (to: string, outPath: string): Promise<string> => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const list = (await (
      await fetch(mailpit("/api/v1/messages?limit=200"))
    ).json()) as {
      messages?: {
        ID: string;
        To?: { Address?: string }[];
        Attachments?: number;
      }[];
    };
    for (const message of list.messages ?? []) {
      if (
        !message.To?.some((t) => t.Address?.toLowerCase() === to.toLowerCase())
      )
        continue;
      const detail = (await (
        await fetch(mailpit(`/api/v1/message/${message.ID}`))
      ).json()) as {
        Attachments?: { PartID: string; FileName: string }[];
      };
      const pdf = detail.Attachments?.find((a) => a.FileName === "NDA.pdf");
      if (!pdf) continue;
      const bytes = Buffer.from(
        await (
          await fetch(
            mailpit(`/api/v1/message/${message.ID}/part/${pdf.PartID}`),
          )
        ).arrayBuffer(),
      );
      writeFileSync(outPath, bytes);
      return execFileSync("pdftotext", ["-enc", "UTF-8", outPath, "-"], {
        encoding: "utf8",
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`no NDA.pdf email to ${to}`);
};

test.describe("Ground floor: the NDA preview matches the signed record @ground-floor", () => {
  let workspaceId: string;
  let ownerId: string;
  let pdfPath: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const workspace = await provisionCoreWorkspace(page);
      workspaceId = workspace.workspaceId;
      ownerId = await getAuthUserIdByEmail(workspace.email);
    } finally {
      await context.close();
    }
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf.addPage([612, 792]).drawText("NDA record", { x: 60, y: 700, font });
    pdfPath = `${workspaceId}/ground-floor-nda-record/${randomUUID()}.pdf`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: pdfPath },
      await pdf.save(),
    );
  });

  for (const language of LANGUAGES) {
    for (const kind of ["document", "room"] as const) {
      test(`${language}, ${kind} link: preview and signed PDF agree across a date boundary`, async ({
        browser,
      }, testInfo) => {
        test.setTimeout(240_000);
        const messages = getPublicMessages(language);
        const english = getPublicMessages("en");
        const coveredName = uniqueName(`NDA record ${language} ${kind}`);
        const template = await insertNdaTemplate({
          workspaceId,
          userId: ownerId,
        });
        let target: { documentId?: string; dataRoomId?: string };
        let path: string;
        let linkId: string;
        if (kind === "document") {
          const document = await insertDocumentFixture({
            workspaceId,
            createdBy: ownerId,
            title: coveredName,
            storagePath: pdfPath,
          });
          const link = await insertLink({
            workspace_id: workspaceId,
            document_id: document.id,
            created_by: ownerId,
            name: uniqueName("NDA record link"),
            apply_watermark: false,
            email_verification: true,
            nda_gate: true,
            nda_template_id: template.id,
            nda_template_snapshot_html: template.body_html,
            public_language_override: language,
          });
          target = { documentId: document.id };
          linkId = link.id;
          path = `/d/${document.id}/${link.id}`;
        } else {
          const room = await insertDataRoom({
            workspaceId,
            userId: ownerId,
            name: coveredName,
          });
          const link = await insertLink({
            workspace_id: workspaceId,
            data_room_id: room.id,
            created_by: ownerId,
            name: uniqueName("NDA record room link"),
            apply_watermark: false,
            can_download: true,
            email_verification: true,
            nda_gate: true,
            nda_template_id: template.id,
            nda_template_snapshot_html: template.body_html,
            public_language_override: language,
          });
          target = { dataRoomId: room.id };
          linkId = link.id;
          path = `/r/${room.id}/${link.id}`;
        }

        const timezoneId = boundaryZone();
        const context = await browser.newContext({
          timezoneId,
          locale: language,
        });
        try {
          const email = uniqueEmail(`nda-record-${language}-${kind}`);
          const baselineMessageId = await getNewestMailpitMessageId({
            to: email,
            subjectIncludes: messages.emails.linkOtpSubject,
          });
          const sinceMs = Date.now();
          const body = { linkId, ...target, email };
          expect(
            (
              await context.request.post("/api/public/links/otp", {
                data: { action: "send", ...body },
              })
            ).status(),
          ).toBe(200);
          const code = await waitForOtpCode({
            to: email,
            sinceMs,
            subjectIncludes: messages.emails.linkOtpSubject,
            baselineMessageId,
          });
          expect(
            (
              await context.request.post("/api/public/links/otp", {
                data: { action: "verify", ...body, code },
              })
            ).status(),
          ).toBe(200);

          const page = await context.newPage();
          await page.goto(path);
          await expect(
            page.getByRole("heading", {
              name: messages.nda.introTitle,
              exact: true,
            }),
          ).toBeVisible({ timeout: 30_000 });
          await page
            .getByRole("button", {
              name: messages.common.continue,
              exact: true,
            })
            .click();
          await expect(
            page.getByRole("button", {
              name: messages.nda.acceptAndSign,
              exact: true,
            }),
          ).toBeVisible({ timeout: 30_000 });
          const previewOpenedAt = Date.now();
          const browserDate = await page.evaluate(() =>
            new Date().toLocaleDateString("en-CA"),
          );
          const preview = flat(await page.locator("body").innerText());

          // The preview: on the shared path the verified viewer sees the
          // covered name; the legacy path never sends it, so the preview
          // keeps the placeholder there. The dates read as the UTC notice in
          // the link's language on both.
          if (process.env.PUBLIC_LINK_ACCESS_DECISION === "legacy") {
            expect(preview, "no covered name on the legacy path").not.toContain(
              coveredName,
            );
          } else {
            expect(preview, "covered name in the preview").toContain(
              coveredName,
            );
          }
          expect(preview).toContain(flat(messages.nda.signingTimeNotice));
          if (language !== "en") {
            expect(preview, "no English fallback in the preview").not.toContain(
              flat(english.nda.signingTimeNotice),
            );
          }

          if (DELAYED.has(`${language}:${kind}`)) {
            await page.waitForTimeout(DELAY_MS); // the delay itself is the condition under test
          }
          await page
            .getByRole("button", {
              name: messages.nda.typeSignature,
              exact: true,
            })
            .click();
          await page.locator("#nda-full-name").fill(SIGNER);
          const clickedAt = Date.now();
          await page
            .getByRole("button", {
              name: messages.nda.acceptAndSign,
              exact: true,
            })
            .click();

          let signedAtIso = "";
          await expect
            .poll(
              async () => {
                const { data } = await db()
                  .from("nda_signatures")
                  .select("signed_at, signed_pdf_path")
                  .eq("link_id", linkId)
                  .eq("email", email)
                  .maybeSingle();
                signedAtIso = data?.signed_at ?? "";
                return Boolean(data?.signed_pdf_path);
              },
              { timeout: 60_000 },
            )
            .toBe(true);
          const signedAt = new Date(signedAtIso);
          expect(
            signedAt.getTime(),
            "recorded at the click, not at the preview",
          ).toBeGreaterThanOrEqual(clickedAt - 5_000);
          expect(signedAt.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
          if (DELAYED.has(`${language}:${kind}`)) {
            expect(signedAt.getTime() - previewOpenedAt).toBeGreaterThanOrEqual(
              DELAY_MS - 1_000,
            );
          }

          const pdfText = flat(
            await signedPdfText(email, testInfo.outputPath("NDA.pdf")),
          );
          const utcTime = flat(formatNdaDateTime(signedAt, language, "UTC"));
          const localTime = flat(
            formatNdaDateTime(signedAt, language, timezoneId),
          );
          console.log(
            `[fact] ${language} ${kind}: browser ${timezoneId} date ${browserDate}, UTC date ${signedAtIso.slice(0, 10)}; PDF time "${utcTime}"${DELAYED.has(`${language}:${kind}`) ? ` after a ${DELAY_MS / 1000} s delay` : ""}`,
          );
          expect(pdfText, "signer name in the PDF").toContain(SIGNER);
          expect(pdfText, "covered name in the PDF").toContain(coveredName);
          expect(pdfText, "signing time in UTC").toContain(utcTime);
          expect(pdfText, "not the browser's local time").not.toContain(
            localTime,
          );
          expect(pdfText, "the effective date").toContain(
            flat(formatNdaDate(signedAt, language)),
          );
          if (language !== "en") {
            expect(pdfText, "no English fallback in the PDF").not.toContain(
              flat(formatNdaDateTime(signedAt, "en", "UTC")),
            );
          }
        } finally {
          await context.close();
        }
      });
    }
  }
});
