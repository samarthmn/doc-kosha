import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import { getPublicMessages } from "../../src/modules/public-links/i18n";
import type { Database } from "../../src/types/generated/supabase";
import { addFolderRule, verifyPublicDataRoomEmail } from "./helpers/bigRoom";
import {
  addAllowedEmail,
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertFolder,
  insertLink,
  insertNdaTemplate,
  revokeLink,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { withOneFailedRead } from "./helpers/readFault";
import { putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), bug B7 (tasks 15 and 18): `nda/sign` runs the checks
// `resolve` runs before its NDA step, before it stores a signature or emails
// the signed PDF with the real name. Each check is hit on its own link; a
// refused request stores no signature and sends no email. An expired link
// that is extended later asks for a new signature. A password-protected room
// link still signs in the browser. Runs on either access path
// (PUBLIC_LINK_ACCESS_DECISION=shared or legacy).

const MODE = process.env.PUBLIC_LINK_ACCESS_DECISION ?? "shared";
const PASSWORD = "ground-floor-b7";
const en = getPublicMessages("en");
const hashPassword = async (value: string) =>
  (await import("bcryptjs")).default.hash(value, 10);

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

type Answer = { status: number; code?: string; body: Record<string, unknown> };
const post = async (
  request: APIRequestContext,
  url: string,
  data: object,
  headers?: Record<string, string>,
): Promise<Answer> => {
  const res = await request.post(url, { data, headers, maxRedirects: 0 });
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

const sign = (
  request: APIRequestContext,
  target: { linkId: string; documentId?: string; dataRoomId?: string },
  extra: Record<string, unknown> = {},
  headers?: Record<string, string>,
) =>
  post(
    request,
    "/api/public/links/nda/sign",
    {
      ...target,
      fullName: "Ground Floor Signer",
      signature: SIGNATURE_PNG,
      ...extra,
    },
    headers,
  );

const signatureRows = async (linkId: string) =>
  (
    await must(
      "signatures",
      db().from("nda_signatures").select("id").eq("link_id", linkId),
    )
  ).length;

const mailpit = (urlPath: string) =>
  `${getE2EEnv().MAILPIT_BASE_URL.replace(/\/+$/g, "")}${urlPath}`;

type MailpitListed = {
  ID: string;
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
/** Emails to `to` that carry an attachment: the signed NDA. */
const ndaEmailsTo = async (to: string) =>
  (await mailTo(to)).filter((message) => (message.Attachments ?? 0) > 0).length;

/** Subject, text and the attached signed PDF (as text) of the NDA email. */
const ndaEmail = async (to: string, outPath: string) => {
  let found: MailpitListed | undefined;
  await expect
    .poll(
      async () => {
        found = (await mailTo(to)).find((m) => (m.Attachments ?? 0) > 0);
        return Boolean(found);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  const detail = (await (
    await fetch(mailpit(`/api/v1/message/${found!.ID}`))
  ).json()) as {
    Subject?: string;
    Text?: string;
    Attachments?: { PartID: string; FileName: string }[];
  };
  const part = detail.Attachments?.find((a) => a.FileName === "NDA.pdf");
  expect(part, "the signed PDF is attached").toBeTruthy();
  const bytes = Buffer.from(
    await (
      await fetch(mailpit(`/api/v1/message/${found!.ID}/part/${part!.PartID}`))
    ).arrayBuffer(),
  );
  writeFileSync(outPath, bytes);
  const pdfText = execFileSync("pdftotext", ["-enc", "UTF-8", outPath, "-"], {
    encoding: "utf8",
  });
  return { subject: detail.Subject ?? "", text: detail.Text ?? "", pdfText };
};

const flat = (text: string) => text.replace(/[\s\u00a0\u202f]+/gu, " ").trim();

test.describe(`Ground floor: nda/sign runs the link's checks first (B7, ${MODE}) @ground-floor`, () => {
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
      pdfPath = `${workspaceId}/b7/${randomUUID()}.pdf`;
      await putTestObject(
        { logicalBucket: STORAGE_BUCKET_NAME, path: pdfPath },
        await makePdf("B7 document"),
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

  const ndaLink = (patch: Record<string, unknown>) =>
    insertLink({
      workspace_id: workspaceId,
      created_by: ownerId,
      name: uniqueName("B7 link"),
      apply_watermark: false,
      email_verification: true,
      nda_gate: true,
      nda_template_id: templateId,
      nda_template_snapshot_html: templateHtml,
      ...patch,
    });

  test("document link: each check refuses before anything is stored or sent; an extended link asks again", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const title = uniqueName("B7 document");
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title,
      storagePath: pdfPath,
    });
    const target = (linkId: string) => ({ linkId, documentId: document.id });
    const results: Record<string, string> = {};
    const refusedLinks: string[] = [];
    const refusedEmails: string[] = [];

    const bare = await browser.newContext();
    try {
      // An unknown link with no cookie: the link check runs first now.
      results["unknown link, no cookie"] = said(
        await sign(bare.request, target(randomUUID())),
      );
      // A host the app does not serve, before any cookie check.
      const hostLink = await ndaLink({ document_id: document.id });
      refusedLinks.push(hostLink.id);
      results["unknown host, no cookie"] = said(
        await sign(
          bare.request,
          target(hostLink.id),
          {},
          {
            "x-forwarded-host": "not-a-dockosha-host.example",
            "x-dockosha-cloudflare-origin-secret": "not-the-secret",
          },
        ),
      );
      // A real link, no verified email.
      results["no email cookie"] = said(
        await sign(bare.request, target(hostLink.id)),
      );
    } finally {
      await bare.close();
    }

    const viewerOn = async (
      label: string,
      change: (linkId: string, email: string) => Promise<void>,
    ) => {
      const link = await ndaLink({ document_id: document.id });
      const email = uniqueEmail(`b7-doc-${label.replace(/\W+/g, "-")}`);
      const viewer = await browser.newContext();
      try {
        await verifyPublicDocumentEmail({
          request: viewer.request,
          linkId: link.id,
          documentId: document.id,
          email,
        });
        await change(link.id, email);
        results[label] = said(await sign(viewer.request, target(link.id)));
      } finally {
        await viewer.close();
      }
      return { link, email };
    };

    const revoked = await viewerOn("revoked", (linkId) => revokeLink(linkId));
    refusedLinks.push(revoked.link.id);
    refusedEmails.push(revoked.email);
    const notAllowed = await viewerOn(
      "allow list, address not on it",
      (linkId) =>
        addAllowedEmail({
          workspaceId,
          linkId,
          email: uniqueEmail("b7-someone-else"),
          userId: ownerId,
        }),
    );
    refusedLinks.push(notAllowed.link.id);
    refusedEmails.push(notAllowed.email);

    // Expired, then extended by the owner: the earlier attempt left nothing,
    // so the viewer has to sign again.
    const expiredLink = await ndaLink({ document_id: document.id });
    const expiredEmail = uniqueEmail("b7-doc-expired");
    const viewer = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: expiredLink.id,
        documentId: document.id,
        email: expiredEmail,
      });
      await must(
        "expire",
        db()
          .from("links")
          .update({ expires_at: new Date(Date.now() - 60_000).toISOString() })
          .eq("id", expiredLink.id),
      );
      results.expired = said(
        await sign(viewer.request, target(expiredLink.id)),
      );
      results["expired: signatures stored"] = String(
        await signatureRows(expiredLink.id),
      );
      await must(
        "extend",
        db()
          .from("links")
          .update({
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          })
          .eq("id", expiredLink.id),
      );
      const status = await post(
        viewer.request,
        "/api/public/links/nda/status",
        {
          ...target(expiredLink.id),
        },
      );
      const resolved = await post(viewer.request, "/api/public/links/resolve", {
        ...target(expiredLink.id),
      });
      const file = await viewer.request.get(
        `/api/public/links/file?${new URLSearchParams({ linkId: expiredLink.id, documentId: document.id })}`,
        { maxRedirects: 0 },
      );
      results["extended: nda/status hasSigned"] = String(status.body.hasSigned);
      results["extended: resolve before signing"] = said(resolved);
      results["extended: file before signing"] = String(file.status());
      // Signing again works: this is also the positive control for the email
      // checks below.
      results["extended: sign"] = said(
        await sign(viewer.request, target(expiredLink.id)),
      );
    } finally {
      await viewer.close();
    }
    await expect
      .poll(() => ndaEmailsTo(expiredEmail), { timeout: 60_000 })
      .toBe(1);

    const stored: Record<string, number> = {};
    for (const linkId of refusedLinks)
      stored[linkId] = await signatureRows(linkId);
    const mailed: Record<string, number> = {};
    for (const email of refusedEmails) mailed[email] = await ndaEmailsTo(email);
    console.log(
      `[fact] B7 document link (${MODE}): ${JSON.stringify(results)}`,
    );
    console.log(
      `[fact] B7 document link (${MODE}): signatures on refused links ${JSON.stringify(Object.values(stored))}, NDA emails to refused viewers ${JSON.stringify(Object.values(mailed))}`,
    );

    expect(results["unknown link, no cookie"]).toBe("404");
    expect(results["unknown host, no cookie"]).toBe("400 INVALID_HOST");
    expect(results["no email cookie"]).toMatch(/^401/);
    expect(results.revoked).toBe("410 REVOKED");
    expect(results["allow list, address not on it"]).toBe(
      "403 EMAIL_NOT_ALLOWED",
    );
    expect(results.expired).toBe("410 EXPIRED");
    expect(results["expired: signatures stored"]).toBe("0");
    expect(results["extended: nda/status hasSigned"]).toBe("false");
    expect(results["extended: resolve before signing"]).toBe(
      "403 NDA_SIGN_REQUIRED",
    );
    // No access cookie was ever given: 401 (no access) or 403, bytes closed.
    expect(results["extended: file before signing"]).toMatch(/^40[13]$/);
    expect(results["extended: sign"]).toBe("200");
    expect(Object.values(stored).every((n) => n === 0)).toBe(true);
    expect(Object.values(mailed).every((n) => n === 0)).toBe(true);
  });

  test("room link: each check refuses before anything is stored or sent; the password opens signing", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const makeRoom = async (label: string) => {
      const room = await insertDataRoom({
        workspaceId,
        userId: ownerId,
        name: uniqueName(`B7 room ${label}`),
      });
      const folder = await insertFolder({
        workspaceId,
        dataRoomId: room.id,
        name: "Folder",
        userId: ownerId,
      });
      const storagePath = `${workspaceId}/b7/${randomUUID()}.pdf`;
      await putTestObject(
        { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: storagePath },
        await makePdf(`B7 ${label}`),
      );
      await insertDocumentFixture({
        workspaceId,
        createdBy: ownerId,
        title: `in-${label}.pdf`,
        storagePath,
        dataRoomId: room.id,
        folderId: folder.id,
      });
      return { room, folder };
    };
    const shared = await makeRoom("shared");
    const results: Record<string, string> = {};
    const refusedLinks: string[] = [];
    const refusedEmails: string[] = [];

    const viewerOn = async (
      label: string,
      options: {
        room?: { id: string };
        patch?: Record<string, unknown>;
        change?: (linkId: string, email: string) => Promise<void>;
        attempts?: Record<string, Record<string, unknown>>;
      },
    ) => {
      const room = options.room ?? shared.room;
      const link = await ndaLink({
        data_room_id: room.id,
        can_download: true,
        ...(options.patch ?? {}),
      });
      const email = uniqueEmail(`b7-room-${label.replace(/\W+/g, "-")}`);
      const viewer = await browser.newContext();
      try {
        await verifyPublicDataRoomEmail({
          request: viewer.request,
          linkId: link.id,
          dataRoomId: room.id,
          email,
        });
        await options.change?.(link.id, email);
        for (const [name, extra] of Object.entries(
          options.attempts ?? { [label]: {} },
        )) {
          results[name] = said(
            await sign(
              viewer.request,
              { linkId: link.id, dataRoomId: room.id },
              extra,
            ),
          );
        }
      } finally {
        await viewer.close();
      }
      return { link, email };
    };
    const refused = (entry: { link: { id: string }; email: string }) => {
      refusedLinks.push(entry.link.id);
      refusedEmails.push(entry.email);
    };

    refused(await viewerOn("revoked", { change: (id) => revokeLink(id) }));
    refused(
      await viewerOn("expired", {
        change: async (id) => {
          await must(
            "expire",
            db()
              .from("links")
              .update({
                expires_at: new Date(Date.now() - 60_000).toISOString(),
              })
              .eq("id", id),
          );
        },
      }),
    );
    refused(
      await viewerOn("block list", {
        change: async (id, email) => {
          await must(
            "block",
            db()
              .from("link_blocked_emails" as never)
              .insert({
                workspace_id: workspaceId,
                link_id: id,
                email,
                created_by: ownerId,
              } as never),
          );
        },
      }),
    );
    refused(
      await viewerOn("allow list, address not on it", {
        change: (id) =>
          addAllowedEmail({
            workspaceId,
            linkId: id,
            email: uniqueEmail("b7-room-someone-else"),
            userId: ownerId,
          }),
      }),
    );
    refused(
      await viewerOn("room rules, no rule for the address", {
        change: (id) =>
          addFolderRule({
            workspaceId,
            linkId: id,
            folderId: shared.folder.id,
            email: uniqueEmail("b7-room-ruled"),
            ownerId,
          }),
      }),
    );
    const disabledRoom = await makeRoom("disabled");
    refused(
      await viewerOn("room disabled", {
        room: disabledRoom.room,
        change: async () => {
          await must(
            "disable",
            db()
              .from("data_rooms")
              .update({ is_disabled: true })
              .eq("id", disabledRoom.room.id),
          );
        },
      }),
    );
    // Password: none and a wrong one are refused (nothing stored); the right
    // one in the request signs. The last one is the positive control.
    const passwordEntry = await viewerOn("password", {
      patch: { password_hash: await hashPassword(PASSWORD) },
      attempts: {
        "password: none": {},
        "password: wrong": { password: "not-the-password" },
        "password: right": { password: PASSWORD },
      },
    });
    await expect
      .poll(() => ndaEmailsTo(passwordEntry.email), { timeout: 60_000 })
      .toBe(1);
    results["password: signatures stored"] = String(
      await signatureRows(passwordEntry.link.id),
    );

    const stored = await Promise.all(refusedLinks.map(signatureRows));
    const mailed = await Promise.all(refusedEmails.map(ndaEmailsTo));
    console.log(`[fact] B7 room link (${MODE}): ${JSON.stringify(results)}`);
    console.log(
      `[fact] B7 room link (${MODE}): signatures on refused links ${JSON.stringify(stored)}, NDA emails to refused viewers ${JSON.stringify(mailed)}`,
    );

    expect(results.revoked).toBe("410 REVOKED");
    expect(results.expired).toBe("410 EXPIRED");
    expect(results["block list"]).toBe("403 EMAIL_NOT_ALLOWED");
    expect(results["allow list, address not on it"]).toBe(
      "403 EMAIL_NOT_ALLOWED",
    );
    expect(results["room rules, no rule for the address"]).toMatch(/^403/);
    expect(results["room disabled"]).toBe("410 ROOM_DISABLED");
    expect(results["password: none"]).toBe("401 PASSWORD_REQUIRED");
    expect(results["password: wrong"]).toBe("401 BAD_PASSWORD");
    expect(results["password: right"]).toBe("200");
    expect(results["password: signatures stored"]).toBe("1");
    expect(stored.every((n) => n === 0)).toBe(true);
    expect(mailed.every((n) => n === 0)).toBe(true);
  });

  test("room link: one failed room-rules read refuses the signature; nothing is stored or sent (round 3 b)", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    // The owner's reproduction (DK-70 round 3, finding b): after email
    // verification the link's allow list is restricted to another address.
    // Signing then answers 403. With one failure injected on the first
    // room-rules read, 5eee59c let the same viewer sign (200), stored the
    // signature and emailed the signed NDA naming the room, while room
    // access still answered 403. A failed read must refuse the signature.
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("B7 room read fault"),
    });
    const folder = await insertFolder({
      workspaceId,
      dataRoomId: room.id,
      name: "Folder",
      userId: ownerId,
    });
    const storagePath = `${workspaceId}/b7/${randomUUID()}.pdf`;
    await putTestObject(
      { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: storagePath },
      await makePdf("B7 read fault"),
    );
    await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "in-read-fault.pdf",
      storagePath,
      dataRoomId: room.id,
      folderId: folder.id,
    });
    const target = (linkId: string) => ({ linkId, dataRoomId: room.id });

    const link = await ndaLink({ data_room_id: room.id, can_download: true });
    const email = uniqueEmail("b7-room-read-fault");
    // Positive control: a viewer on a link without an allow list signs and
    // gets the signed NDA, so the mail check below has something to wait on.
    const controlLink = await ndaLink({
      data_room_id: room.id,
      can_download: true,
    });
    const controlEmail = uniqueEmail("b7-room-read-fault-control");
    const viewer = await browser.newContext();
    const controlViewer = await browser.newContext();
    try {
      await verifyPublicDataRoomEmail({
        request: viewer.request,
        linkId: link.id,
        dataRoomId: room.id,
        email,
      });
      await addAllowedEmail({
        workspaceId,
        linkId: link.id,
        email: uniqueEmail("b7-room-read-fault-other"),
        userId: ownerId,
      });
      const normal = await sign(viewer.request, target(link.id));
      const faulted = await withOneFailedRead("/link_alc_allowed_groups", () =>
        sign(viewer.request, target(link.id)),
      );
      const roomAccess = await post(
        viewer.request,
        "/api/public/links/resolve",
        target(link.id),
      );

      await verifyPublicDataRoomEmail({
        request: controlViewer.request,
        linkId: controlLink.id,
        dataRoomId: room.id,
        email: controlEmail,
      });
      const control = await sign(controlViewer.request, target(controlLink.id));
      await expect
        .poll(() => ndaEmailsTo(controlEmail), { timeout: 60_000 })
        .toBe(1);

      const stored = await signatureRows(link.id);
      const mailed = await ndaEmailsTo(email);
      console.log(
        `[fact] round 3 b (${MODE}): normal ${said(normal)}; one failed rules read ${said(faulted.result)} (fault used: ${faulted.fired}); room access ${said(roomAccess)}; signatures ${stored}, NDA emails ${mailed}; control ${said(control)}`,
      );
      expect(said(normal)).toBe("403 EMAIL_NOT_ALLOWED");
      expect(faulted.fired, "the injected read failure was used").toBe(true);
      expect(said(faulted.result)).toBe("403 ALC_NOT_ALLOWED");
      expect(roomAccess.status).toBe(403);
      expect(stored, "no signature stored").toBe(0);
      expect(mailed, "no NDA email sent").toBe(0);
      expect(said(control)).toBe("200");
      expect(await signatureRows(controlLink.id)).toBe(1);
    } finally {
      await viewer.close();
      await controlViewer.close();
    }
  });

  const openViewer = async (browser: Browser) => {
    const context = await browser.newContext();
    return { context, page: await context.newPage() };
  };

  test("the remaining steps: room host and email cookie, and a link without its NDA text", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("B7 room remaining"),
    });
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: uniqueName("B7 remaining"),
      storagePath: pdfPath,
    });
    const results: Record<string, string> = {};
    const roomLink = await ndaLink({ data_room_id: room.id });
    const bare = await browser.newContext();
    try {
      results["room: unknown host, no cookie"] = said(
        await sign(
          bare.request,
          { linkId: roomLink.id, dataRoomId: room.id },
          {},
          {
            "x-forwarded-host": "not-a-dockosha-host.example",
            "x-dockosha-cloudflare-origin-secret": "not-the-secret",
          },
        ),
      );
      results["room: no email cookie"] = said(
        await sign(bare.request, { linkId: roomLink.id, dataRoomId: room.id }),
      );
    } finally {
      await bare.close();
    }

    // A link that asks for an NDA but holds no NDA text: refused after the
    // email and list checks, before anything is stored or sent.
    const noText = await ndaLink({
      document_id: document.id,
      nda_template_snapshot_html: "",
    });
    const email = uniqueEmail("b7-no-text");
    const viewer = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: noText.id,
        documentId: document.id,
        email,
      });
      results["document: no NDA text"] = said(
        await sign(viewer.request, {
          linkId: noText.id,
          documentId: document.id,
        }),
      );
    } finally {
      await viewer.close();
    }
    const stored = [
      await signatureRows(roomLink.id),
      await signatureRows(noText.id),
    ];
    const mailed = await ndaEmailsTo(email);
    console.log(
      `[fact] B7 remaining steps (${MODE}): ${JSON.stringify(results)}; signatures [${stored.join(",")}], NDA emails ${mailed}`,
    );
    expect(results["room: unknown host, no cookie"]).toBe("400 INVALID_HOST");
    expect(results["room: no email cookie"]).toBe("401");
    expect(results["document: no NDA text"]).toBe("400");
    expect(stored).toEqual([0, 0]);
    expect(mailed).toBe(0);
  });

  test("a password-protected room link still signs in the browser", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("B7 browser room"),
    });
    const link = await ndaLink({
      data_room_id: room.id,
      can_download: true,
      password_hash: await hashPassword(PASSWORD),
    });
    const email = uniqueEmail("b7-room-browser");
    const { context, page } = await openViewer(browser);
    try {
      await verifyPublicDataRoomEmail({
        request: context.request,
        linkId: link.id,
        dataRoomId: room.id,
        email,
      });
      await page.goto(`/r/${room.id}/${link.id}`);
      const passwordInput = page.getByLabel(en.common.accessPasswordLabel, {
        exact: true,
      });
      await expect(passwordInput).toBeVisible({ timeout: 30_000 });
      await passwordInput.fill(PASSWORD);
      await page
        .getByRole("button", { name: en.dataRoom.unlock, exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: en.nda.introTitle, exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page
        .getByRole("button", { name: en.common.continue, exact: true })
        .click();
      await page
        .getByRole("button", { name: en.nda.typeSignature, exact: true })
        .click();
      await page.locator("#nda-full-name").fill("Ground Floor Signer");
      await page
        .getByRole("button", { name: en.nda.acceptAndSign, exact: true })
        .click();
      await expect
        .poll(() => signatureRows(link.id), { timeout: 30_000 })
        .toBe(1);
      await expect(
        page.getByRole("button", { name: en.nda.acceptAndSign, exact: true }),
      ).toBeHidden({ timeout: 30_000 });
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  });

  // Owner question 6: a document link with an NDA and a password asks for
  // the password after the NDA step. What the signer sees and receives when
  // they sign before entering it.
  test("document link with an NDA and a password: what signing before the password shows and sends (owner question 6)", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const title = uniqueName("B7 Q6 secret title");
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: `${title}.pdf`,
      storagePath: pdfPath,
    });
    const link = await ndaLink({
      document_id: document.id,
      password_hash: await hashPassword(PASSWORD),
    });
    const email = uniqueEmail("b7-q6");
    const { context, page } = await openViewer(browser);
    try {
      await verifyPublicDocumentEmail({
        request: context.request,
        linkId: link.id,
        documentId: document.id,
        email,
      });
      await page.goto(`/d/${document.id}/${link.id}`);
      // The document page names its password box by placeholder only.
      const passwordInput = page
        .getByPlaceholder(en.document.enterPasswordPlaceholder, { exact: true })
        .or(page.getByLabel(en.common.accessPasswordLabel, { exact: true }))
        .first();
      const intro = page.getByRole("heading", {
        name: en.nda.introTitle,
        exact: true,
      });
      await expect(intro.or(passwordInput).first()).toBeVisible({
        timeout: 30_000,
      });
      const firstStep = (await intro.isVisible()) ? "NDA" : "password";
      let preview = "";
      if (firstStep === "NDA") {
        await page
          .getByRole("button", { name: en.common.continue, exact: true })
          .click();
        await expect(
          page.getByRole("button", { name: en.nda.acceptAndSign, exact: true }),
        ).toBeVisible({ timeout: 30_000 });
        preview = flat(await page.locator("body").innerText());
        await page
          .getByRole("button", { name: en.nda.typeSignature, exact: true })
          .click();
        await page.locator("#nda-full-name").fill("Ground Floor Signer");
        await page
          .getByRole("button", { name: en.nda.acceptAndSign, exact: true })
          .click();
        await expect
          .poll(() => signatureRows(link.id), { timeout: 30_000 })
          .toBe(1);
      }
      const afterSigning = (await passwordInput
        .waitFor({ state: "visible", timeout: 30_000 })
        .then(
          () => true,
          () => false,
        ))
        ? "password asked"
        : "no password field";
      const outDir = path.join(process.cwd(), "test-results", "b7-q6");
      mkdirSync(outDir, { recursive: true });
      const mail =
        firstStep === "NDA"
          ? await ndaEmail(email, path.join(outDir, `nda-${MODE}.pdf`))
          : null;
      const previewName = preview.includes(title)
        ? "the real title"
        : "not the real title";
      console.log(
        `[fact] Q6 (${MODE}): first step ${firstStep}; preview shows ${previewName}; after signing: ${afterSigning}`,
      );
      if (mail) {
        console.log(
          `[fact] Q6 (${MODE}): email subject "${mail.subject}"; real title in subject ${mail.subject.includes(title)}, in body ${mail.text.includes(title)}, in PDF ${flat(mail.pdfText).includes(title)}`,
        );
        console.log(
          `[fact] Q6 (${MODE}): preview text: ${preview.slice(0, 600)}`,
        );
      }
      // Recorded for the owner; the only fixed expectation is that the
      // password is still asked for before the document opens.
      expect(afterSigning).toBe("password asked");
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  });
});
