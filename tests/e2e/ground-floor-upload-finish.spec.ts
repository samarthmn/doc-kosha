import { createClient } from "@supabase/supabase-js";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { Database } from "../../src/types/generated/supabase";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";

// Sprint 3 (DK-70), task 12: the server finishes uploads. A valid upload
// gives one document, and a repeated finish no second one. A wrong file
// type, a missing object or another workspace gives no usable document.
// UPLOAD_FINISH_MODE=client answers 409 and leaves the browser path.

const CLIENT_MODE = process.env.UPLOAD_FINISH_MODE === "client";

const db = () => {
  const env = getE2EEnv();
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
};

const pdfBytes = async (): Promise<Buffer> => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([612, 792]).drawText("Upload finish", { x: 60, y: 700, font });
  return Buffer.from(await pdf.save());
};

type Prepared = { storagePath: string; intentToken: string; uploadUrl: string };

const prepare = async (
  request: APIRequestContext,
  workspaceId: string,
  filename: string,
  bytes: Buffer,
): Promise<Prepared> => {
  const res = await request.post("/api/storage/upload-url", {
    data: {
      assetKind: "document",
      workspaceId,
      filename,
      contentType: "application/pdf",
      fileSizeBytes: bytes.byteLength,
      folderId: null,
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  const body = (await res.json()) as Prepared;
  expect(body.intentToken).toBeTruthy();
  return body;
};

const put = async (url: string, bytes: Buffer) => {
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/pdf" },
    body: new Uint8Array(bytes),
  });
  expect(res.status).toBe(200);
};

const finish = async (
  request: APIRequestContext,
  body: Record<string, unknown>,
) => {
  const res = await request.post("/api/documents/finish-upload", {
    data: body,
  });
  const json = (await res.json().catch(() => ({}))) as {
    code?: string;
    conversionStarted?: boolean;
    repeated?: boolean;
  };
  return {
    status: res.status(),
    code: json.code,
    conversionStarted: json.conversionStarted,
    repeated: json.repeated,
  };
};

const documentsAt = async (storagePath: string) => {
  const { data, error } = await db()
    .from("documents")
    .select("id")
    .eq("storage_path", storagePath);
  expect(error).toBeNull();
  return data?.length ?? 0;
};

test.describe("Ground floor: the server finishes uploads @ground-floor", () => {
  test("one document per valid upload, none for a wrong type, a missing object or another workspace", async ({
    page,
    browser,
  }) => {
    test.setTimeout(300_000);
    const { workspaceId } = await provisionCoreWorkspace(page);
    const request = page.request;
    const bytes = await pdfBytes();

    // A valid PDF, finished twice.
    const valid = await prepare(request, workspaceId, "valid.pdf", bytes);
    await put(valid.uploadUrl, bytes);
    const finishBody = {
      workspaceId,
      storagePath: valid.storagePath,
      intentToken: valid.intentToken,
    };
    const first = await finish(request, finishBody);
    if (CLIENT_MODE) {
      expect(first).toMatchObject({
        status: 409,
        code: "UPLOAD_FINISH_CLIENT_MODE",
      });
      expect(await documentsAt(valid.storagePath)).toBe(0);
      return;
    }
    expect(first.status).toBe(200);
    const again = await finish(request, finishBody);
    console.log(
      `[fact] finish twice: ${first.status}, then ${again.status} ${again.code ?? ""}`,
    );
    expect(await documentsAt(valid.storagePath)).toBe(1);
    // One conversion: the first finish starts it, the repeat does not.
    console.log(
      `[fact] conversions started: first ${first.conversionStarted}, repeat ${again.conversionStarted} (repeated ${again.repeated})`,
    );
    expect(first.conversionStarted).toBe(true);
    expect(again.repeated).toBe(true);
    expect(again.conversionStarted).toBe(false);

    // Text bytes named .pdf: the stored content decides.
    const text = Buffer.alloc(bytes.byteLength, "not a pdf ");
    const wrongType = await prepare(request, workspaceId, "fake.pdf", text);
    await put(wrongType.uploadUrl, text);
    const refusedType = await finish(request, {
      workspaceId,
      storagePath: wrongType.storagePath,
      intentToken: wrongType.intentToken,
    });
    expect(
      refusedType.status,
      JSON.stringify(refusedType),
    ).toBeGreaterThanOrEqual(400);
    expect(await documentsAt(wrongType.storagePath)).toBe(0);

    // Nothing uploaded.
    const missing = await prepare(request, workspaceId, "missing.pdf", bytes);
    const refusedMissing = await finish(request, {
      workspaceId,
      storagePath: missing.storagePath,
      intentToken: missing.intentToken,
    });
    expect(
      refusedMissing.status,
      JSON.stringify(refusedMissing),
    ).toBeGreaterThanOrEqual(400);
    expect(await documentsAt(missing.storagePath)).toBe(0);

    // Another owner's workspace with this upload's token.
    const otherContext = await browser.newContext();
    try {
      const otherPage = await otherContext.newPage();
      const other = await provisionCoreWorkspace(otherPage);
      const mine = await prepare(request, workspaceId, "mine.pdf", bytes);
      await put(mine.uploadUrl, bytes);
      const crossed = await finish(request, {
        workspaceId: other.workspaceId,
        storagePath: mine.storagePath,
        intentToken: mine.intentToken,
      });
      expect(crossed.status, JSON.stringify(crossed)).toBeGreaterThanOrEqual(
        400,
      );
      // The other owner cannot finish this upload either.
      const stolen = await finish(otherPage.request, {
        workspaceId,
        storagePath: mine.storagePath,
        intentToken: mine.intentToken,
      });
      expect(stolen.status, JSON.stringify(stolen)).toBeGreaterThanOrEqual(400);
      expect(await documentsAt(mine.storagePath)).toBe(0);
      console.log(
        `[fact] refusals: type ${refusedType.status} ${refusedType.code}; missing ${refusedMissing.status} ${refusedMissing.code}; other workspace ${crossed.status} ${crossed.code}; other user ${stolen.status} ${stolen.code}`,
      );
    } finally {
      await otherContext.close();
    }
  });
});
