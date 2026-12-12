import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { Database } from "../../src/types/generated/supabase";
import { signInWithEmailOtp } from "./helpers/auth";
import {
  addRestrictedMember,
  getFeedbackRows,
  insertDataRoom,
  insertDocumentFixture,
  insertLink,
  waitForDocumentByTitle,
  type DocumentRow,
  type LinkRow,
} from "./helpers/db";
import { uploadDocumentsViaModal } from "./helpers/documents";
import { getE2EEnv } from "./helpers/env";
import {
  postFeedback,
  resolvePublicDataRoomLink,
  resolvePublicDocumentLink,
  verifyPublicDocumentEmail,
} from "./helpers/links";
import { waitForMailpitMessages } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";

// DK-12: viewer feedback reaches the owner as a list in analytics, an email
// (to the view-alert recipients) and an owner-only CSV export.
const EMAIL_TIMEOUT_MS = 90_000;
const PDF_TITLE = "feedback.pdf";
const ROOM_FILE_TITLE = "Room terms.pdf";
const COMMENTS_WARNING = "Everyone who opens this link can read every comment.";

const createFeedbackPdf = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  page.drawText("Feedback", { x: 60, y: 700, size: 24, font });
  return await pdf.save();
};

const feedbackRegion = (page: Page) =>
  page.getByRole("region", { name: "Feedback", exact: true });

const postFeedbackRaw = async (args: {
  request: APIRequestContext;
  linkId: string;
  documentId: string;
  data?: Record<string, unknown>;
}) =>
  await args.request.post("/api/public/events", {
    data: {
      kind: "feedback",
      linkId: args.linkId,
      resourceId: args.documentId,
      resourceType: "document",
      submission: { message: "Hello" },
      ...args.data,
    },
  });

test.describe("Feedback reaches the owner @core", () => {
  let setupContext: BrowserContext | undefined;
  let ownerPage: Page;
  let scratchDirectory: string | undefined;
  let ownerEmail: string;
  let workspaceId: string;
  let feedbackDocument: DocumentRow;
  let roomId: string;
  let roomName: string;
  let roomFile: DocumentRow;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    const scratchRoot = path.join(process.cwd(), "tmp");
    await mkdir(scratchRoot, { recursive: true });
    scratchDirectory = await mkdtemp(path.join(scratchRoot, "e2e-feedback-"));
    const pdfPath = path.join(scratchDirectory, PDF_TITLE);
    await writeFile(pdfPath, await createFeedbackPdf());

    setupContext = await browser.newContext();
    ownerPage = await setupContext.newPage();
    const workspace = await provisionCoreWorkspace(ownerPage);
    ownerEmail = workspace.email;
    workspaceId = workspace.workspaceId;
    await uploadDocumentsViaModal(ownerPage, [pdfPath]);
    feedbackDocument = await waitForDocumentByTitle({
      workspaceId,
      title: PDF_TITLE,
      dataRoomId: null,
    });

    const room = await insertDataRoom({
      workspaceId,
      userId: feedbackDocument.created_by,
      name: uniqueName("Feedback room"),
    });
    roomId = room.id;
    roomName = room.name;
    // A room file that reuses the uploaded PDF's stored bytes.
    roomFile = await insertDocumentFixture({
      workspaceId,
      createdBy: feedbackDocument.created_by,
      title: ROOM_FILE_TITLE,
      storagePath: feedbackDocument.storage_path,
      dataRoomId: roomId,
    });
  });

  test.afterAll(async () => {
    try {
      await setupContext?.close();
    } finally {
      if (scratchDirectory) {
        await rm(scratchDirectory, { recursive: true, force: true });
      }
    }
  });

  // Each test has its own link, so its feedback and emails start at none.
  const createDocumentLink = async (
    name: string,
    overrides: Partial<Database["public"]["Tables"]["links"]["Insert"]> = {},
  ): Promise<LinkRow> =>
    await insertLink({
      workspace_id: workspaceId,
      document_id: feedbackDocument.id,
      created_by: feedbackDocument.created_by,
      name: uniqueName(name),
      show_feedback: true,
      apply_watermark: false,
      screenshot_protection: false,
      ...overrides,
    });

  test("feedback on a document link reaches the list and the owner's inbox with the verified sender", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const link = await createDocumentLink("Feedback document link", {
      email_verification: true,
      collect_email_for_analytics: true,
    });
    const viewerEmail = uniqueEmail("feedback-viewer");
    const message = `The totals on page 2 look off ${randomUUID().slice(0, 8)}`;

    const viewer = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: link.id,
        documentId: feedbackDocument.id,
        email: viewerEmail,
      });
      expect(
        await resolvePublicDocumentLink({
          request: viewer.request,
          linkId: link.id,
          documentId: feedbackDocument.id,
        }),
      ).toBe(200);
      // The browser's own email is never trusted; the verified one is kept.
      await postFeedback({
        request: viewer.request,
        linkId: link.id,
        documentId: feedbackDocument.id,
        message,
        email: uniqueEmail("typed-by-viewer"),
      });
    } finally {
      await viewer.close();
    }

    const rows = await getFeedbackRows(link.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].viewer_email).toBe(viewerEmail.toLowerCase());
    expect(rows[0].submission).toEqual({
      message,
      email: viewerEmail.toLowerCase(),
    });

    const [email] = await waitForMailpitMessages({
      to: ownerEmail,
      contentIncludes: message,
      timeoutMs: EMAIL_TIMEOUT_MS,
    });
    expect(email.subject).toBe(
      `${viewerEmail.toLowerCase()} left feedback on ${PDF_TITLE}`,
    );
    expect(email.content).toContain(`Who: ${viewerEmail.toLowerCase()}`);
    expect(email.content).toContain(message);
    expect(email.content).toContain(`Link: ${link.name}`);
    expect(email.content).toContain("turn off Allow feedback");

    await ownerPage.goto(`/documents/view/${feedbackDocument.id}/analytics`, {
      waitUntil: "domcontentloaded",
    });
    const region = feedbackRegion(ownerPage);
    await expect(region.getByText(message)).toBeVisible({ timeout: 30_000 });
    await expect(
      region.getByText(viewerEmail.toLowerCase(), { exact: true }),
    ).toBeVisible();
  });

  test("feedback on a file inside a room reaches the room's list without a sender when the link collects no emails", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: roomId,
      created_by: feedbackDocument.created_by,
      name: uniqueName("Feedback room link"),
      show_feedback: true,
      apply_watermark: false,
      screenshot_protection: false,
    });
    const message = `The room terms need a date ${randomUUID().slice(0, 8)}`;

    const viewer = await browser.newContext();
    try {
      expect(
        await resolvePublicDataRoomLink({
          request: viewer.request,
          linkId: link.id,
          dataRoomId: roomId,
        }),
      ).toBe(200);
      expect(
        await resolvePublicDataRoomLink({
          request: viewer.request,
          linkId: link.id,
          dataRoomId: roomId,
          documentId: roomFile.id,
        }),
      ).toBe(200);
      await postFeedback({
        request: viewer.request,
        linkId: link.id,
        documentId: roomFile.id,
        message,
        email: uniqueEmail("typed-by-room-viewer"),
      });
    } finally {
      await viewer.close();
    }

    const rows = await getFeedbackRows(link.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].viewer_email).toBeNull();
    expect(rows[0].submission).toEqual({ message });

    const [email] = await waitForMailpitMessages({
      to: ownerEmail,
      contentIncludes: message,
      timeoutMs: EMAIL_TIMEOUT_MS,
    });
    expect(email.subject).toBe(`Someone left feedback on ${roomName}`);
    expect(email.content).toContain("Who: Someone");
    expect(email.content).toContain(`Link: ${link.name}`);
    expect(email.content).toContain(`File: ${ROOM_FILE_TITLE}`);
    expect(email.content).toContain(message);

    await ownerPage.goto(`/data-rooms/${roomId}/analytics`, {
      waitUntil: "domcontentloaded",
    });
    const region = feedbackRegion(ownerPage);
    const card = region.getByRole("listitem").filter({ hasText: message });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByText("Email not collected")).toBeVisible();
    await expect(
      card.getByText(ROOM_FILE_TITLE, { exact: true }),
    ).toBeVisible();
    await expect(card.getByText(link.name, { exact: true })).toBeVisible();
  });

  test("the owner's CSV export shows a formula as text", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const link = await createDocumentLink("Feedback formula link");
    const viewer = await browser.newContext();
    try {
      expect(
        await resolvePublicDocumentLink({
          request: viewer.request,
          linkId: link.id,
          documentId: feedbackDocument.id,
        }),
      ).toBe(200);
      await postFeedback({
        request: viewer.request,
        linkId: link.id,
        documentId: feedbackDocument.id,
        message: "=1+1",
      });
    } finally {
      await viewer.close();
    }

    await ownerPage.goto(`/documents/view/${feedbackDocument.id}/analytics`, {
      waitUntil: "domcontentloaded",
    });
    const region = feedbackRegion(ownerPage);
    await expect(
      region.getByRole("listitem").filter({ hasText: link.name }),
    ).toBeVisible({ timeout: 30_000 });

    const exportButton = region.getByRole("button", { name: "Export CSV" });
    await exportButton.focus();
    await expect(exportButton).toBeFocused();
    const downloadPromise = ownerPage.waitForEvent("download");
    await ownerPage.keyboard.press("Enter");
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`feedback-${PDF_TITLE}.csv`);
    const csv = await readFile(await download.path(), "utf8");
    expect(csv).toContain(
      '"created_at","sender_email","link_name","file_name","message"',
    );
    // The cell reads '=1+1, so a spreadsheet shows it as text.
    expect(csv).toContain(`"${link.name}","${PDF_TITLE}","'=1+1"`);
    expect(csv).not.toContain(`,"=1+1"`);
  });

  test("a member who isn't the owner sees the list but cannot export it", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const link = await createDocumentLink("Feedback member link");
    const message = `Seen by the team ${randomUUID().slice(0, 8)}`;
    const viewer = await browser.newContext();
    try {
      expect(
        await resolvePublicDocumentLink({
          request: viewer.request,
          linkId: link.id,
          documentId: feedbackDocument.id,
        }),
      ).toBe(200);
      await postFeedback({
        request: viewer.request,
        linkId: link.id,
        documentId: feedbackDocument.id,
        message,
      });
    } finally {
      await viewer.close();
    }

    const memberEmail = uniqueEmail("feedback-member");
    await addRestrictedMember({
      workspaceId,
      email: memberEmail,
      documentsAccess: "viewer",
      dataRoomsAccessAll: "viewer",
    });
    const memberContext = await browser.newContext();
    try {
      const memberPage = await memberContext.newPage();
      const analyticsPath = `/documents/view/${feedbackDocument.id}/analytics`;
      await signInWithEmailOtp(memberPage, {
        email: memberEmail,
        redirectPath: analyticsPath,
      });
      if (new URL(memberPage.url()).pathname !== analyticsPath) {
        await memberPage.goto(analyticsPath, { waitUntil: "domcontentloaded" });
      }
      const region = feedbackRegion(memberPage);
      await expect(region.getByText(message)).toBeVisible({ timeout: 30_000 });
      await expect(
        region.getByRole("button", { name: "Export CSV" }),
      ).toHaveCount(0);

      const params = new URLSearchParams({
        resourceType: "document",
        resourceId: feedbackDocument.id,
      });
      const list = await memberContext.request.get(
        `/api/analytics/feedback?${params}`,
      );
      expect(list.status()).toBe(200);
      const exported = await memberContext.request.get(
        `/api/analytics/export/feedback?${params}`,
      );
      expect(exported.status()).toBe(403);
    } finally {
      await memberContext.close();
    }
  });

  test("feedback on a link with it off is refused and nothing is saved", async ({
    browser,
  }) => {
    const link = await createDocumentLink("Feedback off link", {
      show_feedback: false,
    });
    const viewer = await browser.newContext();
    try {
      expect(
        await resolvePublicDocumentLink({
          request: viewer.request,
          linkId: link.id,
          documentId: feedbackDocument.id,
        }),
      ).toBe(200);
      const response = await postFeedbackRaw({
        request: viewer.request,
        linkId: link.id,
        documentId: feedbackDocument.id,
      });
      expect(response.status()).toBe(403);
      expect(((await response.json()) as { code?: string }).code).toBe(
        "FEEDBACK_DISABLED",
      );
    } finally {
      await viewer.close();
    }
    expect(await getFeedbackRows(link.id)).toEqual([]);
  });

  test("a direct insert with the public key is refused", async () => {
    const link = await createDocumentLink("Feedback direct insert link");
    const env = getE2EEnv();
    const publicClient = createClient<Database>(
      env.NEXT_PUBLIC_SUPABASE_URL,
      env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { error } = await publicClient.from("feedback").insert({
      workspace_id: workspaceId,
      link_id: link.id,
      resource_type: "document",
      resource_id: feedbackDocument.id,
      submission: { message: "Straight to the database" },
    });
    expect(error?.code).toBe("42501");
    expect(await getFeedbackRows(link.id)).toEqual([]);
  });

  test("a Q&A submission is refused with 400", async ({ browser }) => {
    const link = await createDocumentLink("Feedback qa link");
    const viewer = await browser.newContext();
    try {
      expect(
        await resolvePublicDocumentLink({
          request: viewer.request,
          linkId: link.id,
          documentId: feedbackDocument.id,
        }),
      ).toBe(200);
      const response = await viewer.request.post("/api/public/events", {
        data: {
          kind: "qa",
          linkId: link.id,
          resourceId: feedbackDocument.id,
          resourceType: "document",
          question: "Can we share this with counsel?",
        },
      });
      expect(response.status()).toBe(400);
    } finally {
      await viewer.close();
    }
  });

  test("the link editor says who can read comments, next to Allow comments", async () => {
    const link = await createDocumentLink("Feedback comments link");
    await ownerPage.goto(`/documents/view/${feedbackDocument.id}/share`, {
      waitUntil: "domcontentloaded",
    });
    const row = ownerPage.getByRole("listitem").filter({ hasText: link.name });
    await row.getByRole("button", { name: "Edit" }).click({ timeout: 30_000 });
    await expect(
      ownerPage.getByText("Allow comments", { exact: true }),
    ).toBeVisible();
    await expect(ownerPage.getByText(COMMENTS_WARNING)).toBeVisible();
    await expect(
      ownerPage.getByRole("switch", { name: "Toggle comments" }),
    ).toHaveAccessibleDescription(COMMENTS_WARNING);
  });
});
