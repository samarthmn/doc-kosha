import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { STORAGE_BUCKET_NAME } from "../../src/lib/constants";
import {
  getPublicMessages,
  type PublicMessages,
} from "../../src/modules/public-links/i18n";
import type { Database } from "../../src/types/generated/supabase";
import {
  getAuthUserIdByEmail,
  insertDocumentFixture,
  insertLink,
  insertNdaTemplate,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import {
  insecureCookieFromSetCookie,
  keepSecureCookiesOnHttp,
  shouldKeepSecureCookiesOnHttp,
} from "./helpers/httpCookies";
import { getNewestMailpitMessageId, waitForOtpCode } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), task 17 (former DK-58): on a 360 px phone the NDA
// signature choice keeps its "selected" badge and both choices inside the
// card in every viewer language, works by keyboard and touch, and signing
// completes. Task 18: before signing the viewer sees the UTC notice.

const LANGUAGES = ["fr", "de", "en", "es"] as const;

const db = () => {
  const env = getE2EEnv();
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
};

/** Verifies the email as the gate does; the code email is in the link's language. */
const verifyEmail = async (args: {
  request: import("@playwright/test").APIRequestContext;
  linkId: string;
  documentId: string;
  email: string;
  subject: string;
  context: BrowserContext;
  keepSecureCookies: boolean;
}) => {
  const baselineMessageId = await getNewestMailpitMessageId({
    to: args.email,
    subjectIncludes: args.subject,
  });
  const sinceMs = Date.now();
  const body = {
    linkId: args.linkId,
    documentId: args.documentId,
    email: args.email,
  };
  const send = await args.request.post("/api/public/links/otp", {
    data: { action: "send", ...body },
  });
  expect(send.status()).toBe(200);
  const code = await waitForOtpCode({
    to: args.email,
    sinceMs,
    subjectIncludes: args.subject,
    baselineMessageId,
  });
  const verify = await args.request.post("/api/public/links/otp", {
    data: { action: "verify", ...body, code },
  });
  expect(verify.status()).toBe(200);
  // WebKit drops the app's `Secure` cookies on the http test server (DK-56):
  // the cookie this API call received is copied into the browser without it.
  if (args.keepSecureCookies) {
    for (const { name, value } of verify.headersArray()) {
      if (name.toLowerCase() !== "set-cookie") continue;
      const instruction = insecureCookieFromSetCookie(
        value,
        verify.url(),
        Date.now(),
      );
      if (instruction.action === "set") {
        await args.context.addCookies([instruction.cookie]);
      }
    }
  }
};

const expectInside = async (inner: Locator, outer: Locator, label: string) => {
  const [a, b] = await Promise.all([inner.boundingBox(), outer.boundingBox()]);
  expect(a, `${label} is shown`).not.toBeNull();
  expect(b).not.toBeNull();
  expect(a!.x, `${label} starts inside its card`).toBeGreaterThanOrEqual(
    b!.x - 0.5,
  );
  expect(a!.x + a!.width, `${label} ends inside its card`).toBeLessThanOrEqual(
    b!.x + b!.width + 0.5,
  );
};

const expectNoSidewaysScroll = async (page: Page, label: string) => {
  const widths = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(
    widths.scroll,
    `${label}: the page scrolls sideways`,
  ).toBeLessThanOrEqual(widths.client);
};

/** The badge is fully shown: not clipped by its own box either. */
const expectBadgeWhole = async (badge: Locator, text: string) => {
  await expect(badge).toHaveText(text);
  const clipped = await badge.evaluate(
    (element) => element.scrollWidth > element.clientWidth + 1,
  );
  expect(clipped, `"${text}" is cut off`).toBe(false);
};

test.describe("Ground floor: the NDA signature choice on a 360 px phone @ground-floor", () => {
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
    pdf.addPage([612, 792]).drawText("NDA phone", { x: 60, y: 700, font });
    pdfPath = `${workspaceId}/ground-floor-nda/${randomUUID()}.pdf`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: pdfPath },
      await pdf.save(),
    );
  });

  for (const language of LANGUAGES) {
    test(`${language}: both choices fit, switch by keyboard and touch, and signing completes`, async ({
      browser,
      browserName,
      baseURL,
    }) => {
      const messages: PublicMessages = getPublicMessages(language);
      const nda = messages.nda;
      const document = await insertDocumentFixture({
        workspaceId,
        createdBy: ownerId,
        title: uniqueName(`nda-phone-${language}`),
        storagePath: pdfPath,
      });
      const template = await insertNdaTemplate({
        workspaceId,
        userId: ownerId,
      });
      const link = await insertLink({
        workspace_id: workspaceId,
        document_id: document.id,
        created_by: ownerId,
        name: uniqueName(`NDA phone ${language}`),
        apply_watermark: false,
        email_verification: true,
        nda_gate: true,
        nda_template_id: template.id,
        nda_template_snapshot_html: template.body_html,
        public_language_override: language,
      });
      const context = await browser.newContext({
        viewport: { width: 360, height: 780 },
        hasTouch: true,
        isMobile: true,
      });
      const cookieOptions = { browserName, baseURL };
      await keepSecureCookiesOnHttp(context, cookieOptions);
      try {
        const email = uniqueEmail(`nda-phone-${language}`);
        await verifyEmail({
          request: context.request,
          linkId: link.id,
          documentId: document.id,
          email,
          subject: messages.emails.linkOtpSubject,
          context,
          keepSecureCookies: shouldKeepSecureCookiesOnHttp(
            browserName,
            baseURL,
          ),
        });
        const page = await context.newPage();
        await page.goto(`/d/${document.id}/${link.id}`);
        await expect(
          page.getByRole("heading", { name: nda.introTitle, exact: true }),
        ).toBeVisible({ timeout: 30_000 });
        await page
          .getByRole("button", { name: messages.common.continue, exact: true })
          .click();
        const drawCard = page.getByRole("group", {
          name: nda.drawSignature,
          exact: true,
        });
        const typedCard = page.getByRole("group", {
          name: nda.typeSignature,
          exact: true,
        });
        await expect(drawCard).toBeVisible({ timeout: 30_000 });
        await expect(typedCard).toBeVisible();
        await page.evaluate(async () => {
          await window.document.fonts.ready;
        });
        // Before signing, the preview's dates read as the UTC notice.
        await expect(page.getByText(nda.signingTimeNotice)).toHaveCount(2);

        // Draw, chosen by keyboard.
        const drawButton = drawCard.getByRole("button", {
          name: nda.drawSignature,
          exact: true,
        });
        await drawButton.focus();
        await page.keyboard.press("Enter");
        await expect(drawButton).toHaveAttribute("aria-pressed", "true");
        const drawBadge = drawCard.getByText(nda.selected, { exact: true });
        await expectBadgeWhole(drawBadge, nda.selected);
        await expectInside(drawBadge, drawCard, `"${nda.selected}" (draw)`);
        await expectInside(drawButton, drawCard, `"${nda.drawSignature}"`);
        await expectNoSidewaysScroll(page, `${language} draw`);

        // Typed, chosen by touch.
        const typedButton = typedCard.getByRole("button", {
          name: nda.typeSignature,
          exact: true,
        });
        await typedButton.tap();
        await expect(typedButton).toHaveAttribute("aria-pressed", "true");
        await expect(drawButton).toHaveAttribute("aria-pressed", "false");
        const typedBadge = typedCard.getByText(nda.selected, { exact: true });
        await expectBadgeWhole(typedBadge, nda.selected);
        await expectInside(typedBadge, typedCard, `"${nda.selected}" (typed)`);
        await expectNoSidewaysScroll(page, `${language} typed`);

        await page.locator("#nda-full-name").fill("Ground Floor Signer");
        await expectNoSidewaysScroll(page, `${language} typed with a name`);
        await page
          .getByRole("button", { name: nda.acceptAndSign, exact: true })
          .click();
        await expect
          .poll(
            async () => {
              const { data } = await db()
                .from("nda_signatures")
                .select("id")
                .eq("link_id", link.id)
                .eq("email", email);
              return data?.length ?? 0;
            },
            { timeout: 30_000 },
          )
          .toBe(1);
        await expect(drawCard).toBeHidden({ timeout: 30_000 });
      } finally {
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    });
  }
});
