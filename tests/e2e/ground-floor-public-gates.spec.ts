import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import {
  getAccessCookieKey,
  getEmailCookieKey,
} from "../../src/server/cookieConstants";
import type { Database } from "../../src/types/generated/supabase";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertDocumentFixture,
  insertFolder,
  insertLink,
  insertNdaTemplate,
  revokeLink,
} from "./helpers/db";
import { addFolderRule, verifyPublicDataRoomEmail } from "./helpers/bigRoom";
import { getE2EEnv } from "./helpers/env";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), tasks 9, 14, 15 and 18, and owner decision 5: the
// public-link gates on every route, private comments, and the NDA preview's
// name rule. Each case runs under whichever PUBLIC_LINK_ACCESS_DECISION the
// server was started with; run the spec once per value.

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

const setRoomDisabled = async (dataRoomId: string, disabled: boolean) =>
  must(
    "disable room",
    db()
      .from("data_rooms")
      .update({ is_disabled: disabled })
      .eq("id", dataRoomId)
      .select("id"),
  );

const updateLink = async (
  linkId: string,
  patch: Database["public"]["Tables"]["links"]["Update"],
) => must("update link", db().from("links").update(patch).eq("id", linkId));

const makePdf = async (label: string): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([612, 792]).drawText(label, { x: 60, y: 700, font, size: 18 });
  return pdf.save();
};

// A 1x1 PNG, enough for the NDA signature field.
const SIGNATURE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Answer = { status: number; code?: string; body: Record<string, unknown> };

const answer = async (
  res: Awaited<ReturnType<APIRequestContext["get"]>>,
): Promise<Answer> => {
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return {
    status: res.status(),
    code: typeof body.code === "string" ? body.code : undefined,
    body,
  };
};

const post = async (request: APIRequestContext, path: string, data: object) =>
  answer(await request.post(path, { data, maxRedirects: 0 }));

/** Every route that returns bytes or a fresh URL for a room document. */
const contentCalls = (args: {
  request: APIRequestContext;
  linkId: string;
  dataRoomId: string;
  documentId: string;
}) => {
  const { request, linkId, dataRoomId, documentId } = args;
  return {
    file: async () =>
      answer(
        await request.get(
          `/api/public/links/file?${new URLSearchParams({ linkId, documentId, dataRoomId })}`,
          { maxRedirects: 0 },
        ),
      ),
    "signed-url": () =>
      post(request, "/api/public/links/signed-url", {
        linkId,
        documentId,
        dataRoomId,
        variant: "original",
      }),
    download: () =>
      post(request, "/api/public/links/download", {
        linkId,
        documentId,
        dataRoomId,
      }),
    "download-merged": () =>
      post(request, "/api/public/links/download-merged", {
        linkId,
        dataRoomId,
      }),
    "download-zip": () =>
      post(request, "/api/public/links/download-zip", {
        linkId,
        dataRoomId,
        scope: "room",
      }),
  };
};

const ANCHOR = { rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] };

test.describe("Ground floor: the same public-link rules on every route @ground-floor", () => {
  let ownerContext: BrowserContext | undefined;
  let ownerPage: Page;
  let ownerId: string;
  let workspaceId: string;
  let pdfPath: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    ownerContext = await browser.newContext();
    ownerPage = await ownerContext.newPage();
    const workspace = await provisionCoreWorkspace(ownerPage);
    workspaceId = workspace.workspaceId;
    ownerId = await getAuthUserIdByEmail(workspace.email);
    pdfPath = `${workspaceId}/ground-floor/${randomUUID()}.pdf`;
    // Room files live in the data-room bucket, document links' in the other.
    for (const logicalBucket of [
      STORAGE_BUCKET_NAME,
      DATA_ROOM_STORAGE_BUCKET_NAME,
    ] as const) {
      await putTestObject(
        { logicalBucket, path: pdfPath },
        await makePdf("Ground floor"),
      );
    }
  });

  test.afterAll(async () => {
    await ownerContext?.close();
  });

  const roomWithDeepDocument = async (name: string) => {
    const room = await insertDataRoom({ workspaceId, userId: ownerId, name });
    const top = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Top",
      dataRoomId: room.id,
    });
    const middle = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Middle",
      parentFolderId: top.id,
      dataRoomId: room.id,
    });
    const deep = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Deep",
      parentFolderId: middle.id,
      dataRoomId: room.id,
    });
    const sibling = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Sibling",
      dataRoomId: room.id,
    });
    const deepDocument = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "deep.pdf",
      storagePath: pdfPath,
      folderId: deep.id,
      dataRoomId: room.id,
    });
    return { room, top, middle, deep, sibling, deepDocument };
  };

  test("a viewer who already got in loses every byte and URL once the room is disabled (task 9)", async ({
    browser,
  }) => {
    const { room, deepDocument } = await roomWithDeepDocument(
      uniqueName("Disabled later"),
    );
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Room link"),
      apply_watermark: false,
      can_download: true,
    });
    const viewer = await browser.newContext();
    try {
      const resolved = await post(viewer.request, "/api/public/links/resolve", {
        linkId: link.id,
        dataRoomId: room.id,
      });
      expect(resolved.status).toBe(200);
      expect(
        (
          await post(viewer.request, "/api/public/links/resolve", {
            linkId: link.id,
            dataRoomId: room.id,
            documentId: deepDocument.id,
          })
        ).status,
      ).toBe(200);

      const calls = contentCalls({
        request: viewer.request,
        linkId: link.id,
        dataRoomId: room.id,
        documentId: deepDocument.id,
      });
      // A document three folders deep opens and downloads while the room is on.
      const before: Record<string, number> = {};
      for (const [name, call] of Object.entries(calls)) {
        before[name] = (await call()).status;
      }
      expect(before).toEqual({
        file: 307,
        "signed-url": 200,
        download: 303,
        "download-merged": 200,
        "download-zip": 200,
      });

      await setRoomDisabled(room.id, true);
      const after: Record<string, Answer> = {};
      for (const [name, call] of Object.entries(calls)) {
        after[name] = await call();
      }
      for (const [name, result] of Object.entries(after)) {
        expect(
          { name, status: result.status, code: result.code },
          `${name} after the room is disabled`,
        ).toEqual({ name, status: 410, code: "ROOM_DISABLED" });
        expect(result.body.url, name).toBeUndefined();
        expect(result.body.signedUrl, name).toBeUndefined();
      }
      const watermark = await post(
        viewer.request,
        "/api/public/links/watermark",
        {
          linkId: link.id,
          documentId: deepDocument.id,
          dataRoomId: room.id,
        },
      );
      expect([watermark.status, watermark.code]).toEqual([
        410,
        "ROOM_DISABLED",
      ]);
      const resolveAgain = await post(
        viewer.request,
        "/api/public/links/resolve",
        {
          linkId: link.id,
          dataRoomId: room.id,
          documentId: deepDocument.id,
        },
      );
      expect([resolveAgain.status, resolveAgain.code]).toEqual([
        410,
        "ROOM_DISABLED",
      ]);
    } finally {
      await setRoomDisabled(room.id, false);
      await viewer.close();
    }
  });

  test("room permissions: a top-folder rule covers a deep file, a sibling rule refuses it, and another room's file is refused (task 9)", async ({
    browser,
  }) => {
    const { room, top, sibling, deepDocument } = await roomWithDeepDocument(
      uniqueName("Permissions"),
    );
    const otherRoom = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Other room"),
    });
    const otherDocument = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "other.pdf",
      storagePath: pdfPath,
      dataRoomId: otherRoom.id,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Room rules link"),
      apply_watermark: false,
      can_download: true,
      email_verification: true,
    });
    const allowedEmail = uniqueEmail("rules-top");
    const refusedEmail = uniqueEmail("rules-sibling");
    // One rule per viewer: the top folder for one, the sibling for the other.
    await addFolderRule({
      workspaceId,
      linkId: link.id,
      folderId: top.id,
      email: allowedEmail,
      ownerId,
    });
    await addFolderRule({
      workspaceId,
      linkId: link.id,
      folderId: sibling.id,
      email: refusedEmail,
      ownerId,
    });

    const enter = async (email: string) => {
      const context = await browser.newContext();
      await verifyPublicDataRoomEmail({
        request: context.request,
        linkId: link.id,
        dataRoomId: room.id,
        email,
      });
      expect(
        (
          await post(context.request, "/api/public/links/resolve", {
            linkId: link.id,
            dataRoomId: room.id,
          })
        ).status,
      ).toBe(200);
      return context;
    };

    const allowed = await enter(allowedEmail);
    const refused = await enter(refusedEmail);
    try {
      const allowedCalls = contentCalls({
        request: allowed.request,
        linkId: link.id,
        dataRoomId: room.id,
        documentId: deepDocument.id,
      });
      expect((await allowedCalls.file()).status).toBe(307);
      expect((await allowedCalls.download()).status).toBe(303);

      const refusedCalls = contentCalls({
        request: refused.request,
        linkId: link.id,
        dataRoomId: room.id,
        documentId: deepDocument.id,
      });
      for (const name of ["file", "signed-url", "download"] as const) {
        const result = await refusedCalls[name]();
        expect([name, result.status], name).toEqual([name, 403]);
      }

      const foreign = contentCalls({
        request: allowed.request,
        linkId: link.id,
        dataRoomId: room.id,
        documentId: otherDocument.id,
      });
      for (const name of ["file", "signed-url", "download"] as const) {
        const result = await foreign[name]();
        expect([name, result.status], name).toEqual([name, 403]);
      }
    } finally {
      await allowed.close();
      await refused.close();
    }
  });

  test("NDA on a room link: merged and ZIP downloads, facts for the owner (tasks 9, 15)", async ({
    browser,
  }) => {
    const { room, deepDocument } = await roomWithDeepDocument(
      uniqueName("NDA room"),
    );
    const template = await insertNdaTemplate({ workspaceId, userId: ownerId });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("NDA room link"),
      apply_watermark: false,
      can_download: true,
      email_verification: true,
      nda_gate: true,
      nda_template_id: template.id,
      nda_template_snapshot_html: template.body_html,
    });
    const email = uniqueEmail("nda-room");
    const viewer = await browser.newContext();
    try {
      await verifyPublicDataRoomEmail({
        request: viewer.request,
        linkId: link.id,
        dataRoomId: room.id,
        email,
      });
      const unsigned = await post(viewer.request, "/api/public/links/resolve", {
        linkId: link.id,
        dataRoomId: room.id,
      });
      expect(unsigned.code).toBe("NDA_SIGN_REQUIRED");

      // An unsigned viewer holds only the verified-email cookie. Sent under
      // the access cookie's name, it must not stand in for the access the
      // NDA step grants.
      const emailCookie = (await viewer.cookies()).find(
        (cookie) =>
          cookie.name === getEmailCookieKey("data_room", room.id, link.id),
      );
      expect(emailCookie, "the email cookie is set").toBeTruthy();
      await viewer.addCookies([
        {
          ...emailCookie!,
          name: getAccessCookieKey("data_room", room.id, link.id),
        },
      ]);
      const calls = contentCalls({
        request: viewer.request,
        linkId: link.id,
        dataRoomId: room.id,
        documentId: deepDocument.id,
      });
      const swapped: Record<string, number> = {};
      for (const [name, call] of Object.entries(calls)) {
        swapped[name] = (await call()).status;
      }
      test.info().annotations.push({
        type: "email cookie as access cookie",
        description: JSON.stringify(swapped),
      });
      console.log(
        `[fact] email cookie as access cookie: ${JSON.stringify(swapped)}`,
      );
      expect(
        Object.entries(swapped).filter(([, status]) =>
          [200, 303, 307].includes(status),
        ),
        `an unsigned viewer got bytes or a URL: ${JSON.stringify(swapped)}`,
      ).toEqual([]);
    } finally {
      await viewer.close();
    }
  });

  test("NDA on a room link: a signature removed while the access cookie lives (tasks 9, 15)", async ({
    browser,
  }) => {
    const { room, deepDocument } = await roomWithDeepDocument(
      uniqueName("NDA removed"),
    );
    const template = await insertNdaTemplate({ workspaceId, userId: ownerId });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("NDA removed link"),
      apply_watermark: false,
      can_download: true,
      email_verification: true,
      nda_gate: true,
      nda_template_id: template.id,
      nda_template_snapshot_html: template.body_html,
    });
    const email = uniqueEmail("nda-removed");
    const viewer = await browser.newContext();
    try {
      await verifyPublicDataRoomEmail({
        request: viewer.request,
        linkId: link.id,
        dataRoomId: room.id,
        email,
      });
      await must(
        "signature",
        db()
          .from("nda_signatures")
          .insert({
            workspace_id: workspaceId,
            link_id: link.id,
            data_room_id: room.id,
            email,
            full_name: "Ground Floor Viewer",
            signed_pdf_path: `${workspaceId}/ground-floor/signed-${randomUUID()}.pdf`,
          }),
      );
      expect(
        (
          await post(viewer.request, "/api/public/links/resolve", {
            linkId: link.id,
            dataRoomId: room.id,
          })
        ).status,
      ).toBe(200);
      await must(
        "remove signature",
        db().from("nda_signatures").delete().eq("link_id", link.id),
      );
      const calls = contentCalls({
        request: viewer.request,
        linkId: link.id,
        dataRoomId: room.id,
        documentId: deepDocument.id,
      });
      const results: Record<string, string> = {};
      for (const [name, call] of Object.entries(calls)) {
        const result = await call();
        results[name] = `${result.status} ${result.code ?? ""}`.trim();
      }
      // Recorded for the owner's decision; see the gate table's exemptions.
      console.log(`[fact] NDA signature removed: ${JSON.stringify(results)}`);
      expect(results.file).toMatch(/^403/);
      expect(results["signed-url"]).toMatch(/^403/);
      expect(results.download).toMatch(/^403/);
    } finally {
      await viewer.close();
    }
  });

  test("signing and code requests on a revoked or expired link: facts for the owner (tasks 9, 15)", async ({
    browser,
  }) => {
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "revoked-nda.pdf",
      storagePath: pdfPath,
    });
    const template = await insertNdaTemplate({ workspaceId, userId: ownerId });
    const results: Record<string, string> = {};
    for (const ending of ["revoked", "expired"] as const) {
      const link = await insertLink({
        workspace_id: workspaceId,
        document_id: document.id,
        created_by: ownerId,
        name: uniqueName(`NDA ${ending}`),
        apply_watermark: false,
        email_verification: true,
        nda_gate: true,
        nda_template_id: template.id,
        nda_template_snapshot_html: template.body_html,
      });
      const email = uniqueEmail(`nda-${ending}`);
      const viewer = await browser.newContext();
      try {
        await verifyPublicDocumentEmail({
          request: viewer.request,
          linkId: link.id,
          documentId: document.id,
          email,
        });
        if (ending === "revoked") await revokeLink(link.id);
        else
          await updateLink(link.id, {
            expires_at: new Date(Date.now() - 60_000).toISOString(),
          });
        const otp = await post(viewer.request, "/api/public/links/otp", {
          action: "send",
          linkId: link.id,
          documentId: document.id,
          email,
        });
        const sign = await post(viewer.request, "/api/public/links/nda/sign", {
          linkId: link.id,
          documentId: document.id,
          fullName: "Ground Floor Viewer",
          signature: SIGNATURE_PNG,
        });
        const resolved = await post(
          viewer.request,
          "/api/public/links/resolve",
          {
            linkId: link.id,
            documentId: document.id,
          },
        );
        results[`${ending} otp`] = `${otp.status} ${otp.code ?? ""}`.trim();
        results[`${ending} nda/sign`] =
          `${sign.status} ${sign.code ?? ""}`.trim();
        results[`${ending} resolve`] =
          `${resolved.status} ${resolved.code ?? ""}`.trim();
        const signatures = await must(
          "signatures",
          db().from("nda_signatures").select("id").eq("link_id", link.id),
        );
        results[`${ending} signature rows`] = String(signatures.length);
        if (ending === "expired") {
          // Owner question: the owner extends the link again. A revoked link
          // cannot be brought back in the product, so only expiry is tried.
          await updateLink(link.id, {
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          });
          const status = await post(
            viewer.request,
            "/api/public/links/nda/status",
            { linkId: link.id, documentId: document.id },
          );
          const again = await post(
            viewer.request,
            "/api/public/links/resolve",
            { linkId: link.id, documentId: document.id },
          );
          const file = await answer(
            await viewer.request.get(
              `/api/public/links/file?${new URLSearchParams({ linkId: link.id, documentId: document.id })}`,
              { maxRedirects: 0 },
            ),
          );
          results["extended nda/status hasSigned"] = String(
            (status.body as { hasSigned?: unknown }).hasSigned,
          );
          results["extended resolve"] =
            `${again.status} ${again.code ?? ""}`.trim();
          results["extended file"] = `${file.status} ${file.code ?? ""}`.trim();
        }
      } finally {
        await viewer.close();
      }
    }
    console.log(`[fact] revoked/expired: ${JSON.stringify(results)}`);
    // The resolve itself still refuses both links.
    expect(results["revoked resolve"]).toMatch(/^(403|410)/);
    expect(results["expired resolve"]).toMatch(/^(403|410)/);
    // Owner decision 2 (round 5): no code is sent on a revoked or expired
    // link (OTP_LINK_AVAILABILITY=refuse, the default); `allow` sends one
    // as before.
    if (process.env.OTP_LINK_AVAILABILITY === "allow") {
      expect(results["revoked otp"]).toBe("200");
      expect(results["expired otp"]).toBe("200");
    } else {
      expect(results["revoked otp"]).toBe("410 REVOKED");
      expect(results["expired otp"]).toBe("410 EXPIRED");
    }
    // B7: signing is refused too, nothing is stored, and an expired link
    // that is extended asks for a new signature.
    expect(results["revoked nda/sign"]).toBe("410 REVOKED");
    expect(results["expired nda/sign"]).toBe("410 EXPIRED");
    expect(results["revoked signature rows"]).toBe("0");
    expect(results["expired signature rows"]).toBe("0");
    expect(results["extended nda/status hasSigned"]).toBe("false");
    expect(results["extended resolve"]).toBe("403 NDA_SIGN_REQUIRED");
    // No access cookie was ever given, so the file answers 401 (no access)
    // or 403; either way the bytes stay closed.
    expect(results["extended file"]).toMatch(/^40[13]/);
  });

  test("comments on an NDA link: all six operations need the signature, and the email where required (decision 5)", async ({
    browser,
  }) => {
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "comments-nda.pdf",
      storagePath: pdfPath,
    });
    const template = await insertNdaTemplate({ workspaceId, userId: ownerId });
    const link = await insertLink({
      workspace_id: workspaceId,
      document_id: document.id,
      created_by: ownerId,
      name: uniqueName("Comments NDA"),
      apply_watermark: false,
      comments_enabled: true,
      email_verification: true,
      nda_gate: true,
      nda_template_id: template.id,
      nda_template_snapshot_html: template.body_html,
    });
    const email = uniqueEmail("comments-nda");
    const viewer = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: link.id,
        documentId: document.id,
        email,
      });
      await must(
        "signature",
        db()
          .from("nda_signatures")
          .insert({
            workspace_id: workspaceId,
            link_id: link.id,
            document_id: document.id,
            email,
            full_name: "Ground Floor Viewer",
            signed_pdf_path: `${workspaceId}/ground-floor/signed-${randomUUID()}.pdf`,
          }),
      );
      expect(
        (
          await post(viewer.request, "/api/public/links/resolve", {
            linkId: link.id,
            documentId: document.id,
          })
        ).status,
      ).toBe(200);
      const created = await post(
        viewer.request,
        "/api/public/comments/thread",
        {
          linkId: link.id,
          documentId: document.id,
          pageNumber: 1,
          anchor: ANCHOR,
          body: "Signed viewer comment",
        },
      );
      expect(created.status).toBe(200);
      const thread = created.body.thread as { id: string } | undefined;
      const threadId =
        thread?.id ?? (created.body.threadId as string | undefined);
      expect(threadId, JSON.stringify(created.body)).toBeTruthy();
      const messageId =
        ((created.body.thread as { messages?: { id: string }[] } | undefined)
          ?.messages?.[0]?.id as string | undefined) ?? randomUUID();

      const six = (request: APIRequestContext) => ({
        list: async () =>
          answer(
            await request.get(
              `/api/public/comments/threads?${new URLSearchParams({ linkId: link.id, documentId: document.id })}`,
            ),
          ),
        read: async () =>
          answer(
            await request.get(
              `/api/public/comments/thread?${new URLSearchParams({ linkId: link.id, threadId: threadId! })}`,
            ),
          ),
        create: () =>
          post(request, "/api/public/comments/thread", {
            linkId: link.id,
            documentId: document.id,
            pageNumber: 1,
            anchor: ANCHOR,
            body: "Should be refused",
          }),
        reply: () =>
          post(request, "/api/public/comments/reply", {
            linkId: link.id,
            threadId,
            body: "Should be refused",
          }),
        resolve: () =>
          post(request, "/api/public/comments/resolve", {
            linkId: link.id,
            threadId,
            action: "resolve",
          }),
        delete: () =>
          post(request, "/api/public/comments/delete", {
            linkId: link.id,
            messageId,
          }),
      });

      // The owner takes the signature away within the cookie's hour.
      await must(
        "remove signature",
        db().from("nda_signatures").delete().eq("link_id", link.id),
      );
      for (const [name, call] of Object.entries(six(viewer.request))) {
        const result = await call();
        expect([name, result.status, result.code], name).toEqual([
          name,
          403,
          "NDA_SIGNATURE_REQUIRED",
        ]);
      }

      // A viewer who holds the access cookie but no verified email.
      const noEmail = await browser.newContext();
      try {
        const cookies = (await viewer.cookies()).filter(
          (cookie) =>
            cookie.name ===
            getAccessCookieKey("document", document.id, link.id),
        );
        expect(cookies).toHaveLength(1);
        await noEmail.addCookies(cookies);
        for (const [name, call] of Object.entries(six(noEmail.request))) {
          const result = await call();
          expect([name, result.status, result.code], name).toEqual([
            name,
            401,
            "EMAIL_VERIFICATION_REQUIRED",
          ]);
        }
      } finally {
        await noEmail.close();
      }
    } finally {
      await viewer.close();
    }
  });

  test("private comments: two verified viewers on one link see only their own conversation (task 14)", async ({
    browser,
  }) => {
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title: "private-comments.pdf",
      storagePath: pdfPath,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      document_id: document.id,
      created_by: ownerId,
      name: uniqueName("Private comments"),
      apply_watermark: false,
      comments_enabled: true,
      email_verification: true,
      comments_visibility: "private",
    });
    const enter = async (email: string) => {
      const context = await browser.newContext();
      await verifyPublicDocumentEmail({
        request: context.request,
        linkId: link.id,
        documentId: document.id,
        email,
      });
      expect(
        (
          await post(context.request, "/api/public/links/resolve", {
            linkId: link.id,
            documentId: document.id,
          })
        ).status,
      ).toBe(200);
      return context;
    };
    const alice = await enter(uniqueEmail("alice"));
    const bob = await enter(uniqueEmail("bob"));
    const list = async (request: APIRequestContext) =>
      answer(
        await request.get(
          `/api/public/comments/threads?${new URLSearchParams({ linkId: link.id, documentId: document.id })}`,
        ),
      );
    try {
      const created = await post(alice.request, "/api/public/comments/thread", {
        linkId: link.id,
        documentId: document.id,
        pageNumber: 1,
        anchor: ANCHOR,
        body: "Alice's private question",
      });
      expect(created.status).toBe(200);
      const aliceThread = created.body.thread as {
        id: string;
        messages?: { id: string }[];
      };
      expect(aliceThread?.id).toBeTruthy();
      const aliceMessageId = aliceThread.messages?.[0]?.id;

      const aliceList = await list(alice.request);
      expect(JSON.stringify(aliceList.body)).toContain(
        "Alice's private question",
      );

      const bobList = await list(bob.request);
      expect(bobList.status).toBe(200);
      const bobText = JSON.stringify(bobList.body);
      expect(bobText).not.toContain("Alice's private question");
      expect(bobText).not.toContain(aliceThread.id);
      expect(bobText.toLowerCase()).not.toContain("alice");

      // Bob cannot reach Alice's thread by id.
      const bobRead = await answer(
        await bob.request.get(
          `/api/public/comments/thread?${new URLSearchParams({ linkId: link.id, threadId: aliceThread.id })}`,
        ),
      );
      expect([bobRead.status, bobRead.code]).toEqual([404, "THREAD_NOT_FOUND"]);
      const bobReply = await post(bob.request, "/api/public/comments/reply", {
        linkId: link.id,
        threadId: aliceThread.id,
        body: "Bob butts in",
      });
      expect([bobReply.status, bobReply.code]).toEqual([
        404,
        "THREAD_NOT_FOUND",
      ]);
      const bobResolve = await post(
        bob.request,
        "/api/public/comments/resolve",
        {
          linkId: link.id,
          threadId: aliceThread.id,
          action: "resolve",
        },
      );
      expect([bobResolve.status, bobResolve.code]).toEqual([
        404,
        "THREAD_NOT_FOUND",
      ]);
      if (aliceMessageId) {
        const bobDelete = await post(
          bob.request,
          "/api/public/comments/delete",
          {
            linkId: link.id,
            messageId: aliceMessageId,
          },
        );
        expect(bobDelete.status).toBe(404);
      }

      // An unverified viewer with no cookies sees nothing.
      const stranger = await browser.newContext();
      try {
        const strangerList = await list(stranger.request);
        expect(strangerList.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(strangerList.body)).not.toContain(
          "Alice's private question",
        );
      } finally {
        await stranger.close();
      }

      // Switching the link to shared publishes no earlier private thread.
      await updateLink(link.id, { comments_visibility: "shared" });
      const bobAfter = JSON.stringify((await list(bob.request)).body);
      expect(bobAfter).not.toContain("Alice's private question");
      const sharedThread = await post(
        bob.request,
        "/api/public/comments/thread",
        {
          linkId: link.id,
          documentId: document.id,
          pageNumber: 1,
          anchor: ANCHOR,
          body: "Bob's shared note",
        },
      );
      expect(sharedThread.status).toBe(200);
      expect(JSON.stringify((await list(alice.request)).body)).toContain(
        "Bob's shared note",
      );
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  test("the NDA preview names the document only after the email check and every other check (task 18)", async ({
    browser,
  }) => {
    const title = uniqueName("Covered title");
    const document = await insertDocumentFixture({
      workspaceId,
      createdBy: ownerId,
      title,
      storagePath: pdfPath,
    });
    const template = await insertNdaTemplate({ workspaceId, userId: ownerId });
    const make = (
      extra: Partial<Database["public"]["Tables"]["links"]["Insert"]> = {},
    ) =>
      insertLink({
        workspace_id: workspaceId,
        document_id: document.id,
        created_by: ownerId,
        name: uniqueName("Covered"),
        apply_watermark: false,
        email_verification: true,
        nda_gate: true,
        nda_template_id: template.id,
        nda_template_snapshot_html: template.body_html,
        ...extra,
      });
    const plain = await make();
    const viewer = await browser.newContext();
    try {
      const before = await post(viewer.request, "/api/public/links/resolve", {
        linkId: plain.id,
        documentId: document.id,
      });
      expect(before.body.covered_name).toBeUndefined();
      expect(JSON.stringify(before.body)).not.toContain(title);

      await verifyPublicDocumentEmail({
        request: viewer.request,
        linkId: plain.id,
        documentId: document.id,
        email: uniqueEmail("covered"),
      });
      const after = await post(viewer.request, "/api/public/links/resolve", {
        linkId: plain.id,
        documentId: document.id,
      });
      expect(after.code).toBe("NDA_SIGN_REQUIRED");
      test.info().annotations.push({
        type: "covered_name after verification",
        description: String(after.body.covered_name ?? "(none)"),
      });
      if (process.env.PUBLIC_LINK_ACCESS_DECISION === "legacy") {
        expect(after.body.covered_name).toBeUndefined();
      } else {
        expect(after.body.covered_name).toBe(title);
      }
    } finally {
      await viewer.close();
    }

    // A password step still ahead keeps the name hidden.
    const { default: bcrypt } = await import("bcryptjs");
    const withPassword = await make({
      password_hash: await bcrypt.hash("ground-floor", 10),
    });
    const second = await browser.newContext();
    try {
      await verifyPublicDocumentEmail({
        request: second.request,
        linkId: withPassword.id,
        documentId: document.id,
        email: uniqueEmail("covered-password"),
      });
      const gated = await post(second.request, "/api/public/links/resolve", {
        linkId: withPassword.id,
        documentId: document.id,
      });
      expect(gated.body.covered_name).toBeUndefined();
      expect(JSON.stringify(gated.body)).not.toContain(title);
    } finally {
      await second.close();
    }
  });
});
