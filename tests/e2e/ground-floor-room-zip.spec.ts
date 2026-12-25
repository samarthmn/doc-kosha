import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
} from "@playwright/test";
import { unzipSync } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  BRANDING_ASSETS_BUCKET_NAME,
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import type { Database } from "../../src/types/generated/supabase";
import { addFolderRule, verifyPublicDataRoomEmail } from "./helpers/bigRoom";
import { signInWithEmailOtp } from "./helpers/auth";
import {
  addRestrictedMember,
  getAuthUserIdByEmail,
  insertDataRoom,
  insertFolder,
  insertLink,
  insertWatermark,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { verifyPublicDocumentEmail } from "./helpers/links";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { withOneFailedRead } from "./helpers/readFault";
import { deleteTestObject, putTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), task 16 and owner decision 3: a room ZIP up to 100 files
// downloads at once; above that the viewer gets one background ZIP, refused
// above 20,000 files or 10 GiB (exactly at a ceiling is allowed).
//
// The background job is driven through the job tick the server exposes,
// because the local ticker stays off under Playwright. The tick accepts the
// processor secret or, as its fallback, the cookie secret; CI sets only the
// cookie secret.

const DIRECT_MAX_FILES = 100;
const BACKGROUND_MAX_FILES = 20_000;
const BACKGROUND_MAX_BYTES = 10 * 1024 * 1024 * 1024;
const BACKGROUND_JOBS_OFF = process.env.BACKGROUND_JOBS === "off";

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

const processorSecrets = (): string[] =>
  [
    process.env.LIFECYCLE_PROCESSOR_SECRET,
    process.env.COOKIE_SECRET,
    ...readEnvFileSecrets(),
  ].filter((value): value is string => Boolean(value));

// The managed server reads .env.local itself; the test process does not.
const readEnvFileSecrets = (): string[] => {
  try {
    const text = readFileSync(".env.local", "utf8");
    return ["LIFECYCLE_PROCESSOR_SECRET", "COOKIE_SECRET"].flatMap((key) => {
      const match = text.match(new RegExp(`^${key}=["']?([^"'\\n]+)`, "m"));
      return match ? [match[1]] : [];
    });
  } catch {
    return [];
  }
};

/** Runs due jobs until the given job is no longer queued or running. */
const runJobsUntilSettled = async (
  request: APIRequestContext,
  jobId: string,
  timeoutMs = 180_000,
  tickBudgetMs = 20_000,
): Promise<{ status: string; ticks: number }> => {
  const secrets = processorSecrets();
  let authorization: string | null = null;
  for (const secret of secrets) {
    const res = await request.post("/api/internal/jobs/process", {
      headers: { authorization: `Bearer ${secret}` },
      data: { wait: true, budgetMs: 1_000 },
    });
    if (res.status() === 200) {
      authorization = `Bearer ${secret}`;
      break;
    }
  }
  expect(authorization, "a processor secret the server accepts").not.toBeNull();
  let status = "";
  let ticks = 0;
  await expect
    .poll(
      async () => {
        ticks += 1;
        await request.post("/api/internal/jobs/process", {
          headers: { authorization: authorization! },
          data: { wait: true, budgetMs: tickBudgetMs },
        });
        const { data } = await db()
          .from("background_jobs" as never)
          .select("status")
          .eq("id", jobId)
          .single();
        status = (data as { status?: string } | null)?.status ?? "";
        return status;
      },
      { timeout: timeoutMs, intervals: [500, 1_000, 2_000] },
    )
    .not.toMatch(/^(queued|running)$/);
  return { status, ticks };
};

// Checks every entry's CRC and size without holding the archive in memory.
const ZIP_CHECK = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    bad = z.testzip()
    infos = [i for i in z.infolist() if not i.is_dir()]
    print(json.dumps({"bad": bad, "files": len(infos), "sizes": sorted({i.file_size for i in infos}), "zip64": any(i.file_size >= 0xFFFFFFFF or i.header_offset >= 0xFFFFFFFF for i in infos)}))
`;

const insertDocumentRows = async (args: {
  workspaceId: string;
  ownerId: string;
  dataRoomId: string;
  storagePath: string;
  count: number;
  sizeBytes: (index: number) => number;
}): Promise<void> => {
  const batch = 1_000;
  for (let start = 0; start < args.count; start += batch) {
    const rows = Array.from(
      { length: Math.min(batch, args.count - start) },
      (_, offset) => {
        const index = start + offset;
        return {
          workspace_id: args.workspaceId,
          created_by: args.ownerId,
          data_room_id: args.dataRoomId,
          title: `file-${String(index).padStart(5, "0")}.pdf`,
          file_type: "pdf",
          size_bytes: args.sizeBytes(index),
          storage_path: args.storagePath,
          conversion_status: "completed",
        };
      },
    );
    const { error } = await db().from("documents").insert(rows);
    if (error) throw new Error(`documents ${start}: ${error.message}`);
  }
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
  path: string,
  data: object,
  timeout?: number,
): Promise<Answer> => {
  const res = await request.post(path, { data, maxRedirects: 0, timeout });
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

test.describe("Ground floor: room ZIP sizes and ceilings @ground-floor", () => {
  let ownerContext: BrowserContext | undefined;
  let ownerId: string;
  let workspaceId: string;
  let pdfPath: string;
  let pdfBytes: Uint8Array;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    ownerContext = await browser.newContext();
    const page = await ownerContext.newPage();
    const workspace = await provisionCoreWorkspace(page);
    workspaceId = workspace.workspaceId;
    ownerId = await getAuthUserIdByEmail(workspace.email);
    pdfPath = `${workspaceId}/ground-floor-zip/${randomUUID()}.pdf`;
    pdfBytes = await makePdf("Room ZIP");
    // Room files live in the data-room bucket, document links' in the other.
    for (const logicalBucket of [
      STORAGE_BUCKET_NAME,
      DATA_ROOM_STORAGE_BUCKET_NAME,
    ] as const) {
      await putTestObject({ logicalBucket, path: pdfPath }, pdfBytes);
    }
  });

  test.afterAll(async () => {
    await ownerContext?.close();
  });

  const roomLink = async (name: string, count: number, size = 64) => {
    const room = await insertDataRoom({ workspaceId, userId: ownerId, name });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: pdfPath,
      count,
      sizeBytes: () => size,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("ZIP link"),
      apply_watermark: false,
      can_download: true,
    });
    return { room, link };
  };

  const enterRoom = async (
    request: APIRequestContext,
    linkId: string,
    dataRoomId: string,
  ) => {
    const resolved = await post(request, "/api/public/links/resolve", {
      linkId,
      dataRoomId,
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
  };

  test("round 7: real viewers on document and room links, with and without a password, use every route with the access cookie they were given", async ({
    browser,
  }) => {
    // Fix round 7 (DK-70) changed the one access cookie check every route
    // uses, and the room ZIP job's step check now signs its cookie through
    // the new helper. The cookie a viewer gets from resolve must still open
    // every route on both access paths; without it, the routes refuse.
    test.setTimeout(300_000);
    const PASSWORD = "round-seven";
    const bcrypt = (await import("bcryptjs")).default;
    const passwordHash = await bcrypt.hash(PASSWORD, 10);
    const facts: string[] = [];
    const ok = (label: string, answer: Answer) => {
      facts.push(`${label} ${answer.status}`);
      expect(
        answer.status,
        `${label}: ${JSON.stringify(answer.body).slice(0, 200)}`,
      ).toBeLessThan(400);
    };
    const accessCookieKind = async (context: BrowserContext) => {
      const access = (await context.cookies()).filter((cookie) =>
        cookie.name.startsWith("dk_acc_"),
      );
      expect(access.length, "the server set an access cookie").toBeGreaterThan(
        0,
      );
      return access
        .map(
          (cookie) =>
            (
              JSON.parse(
                Buffer.from(cookie.value.split(".")[0], "base64url").toString(),
              ) as { kind?: string }
            ).kind,
        )
        .join(",");
    };

    for (const withPassword of [false, true]) {
      const tag = withPassword ? "password" : "no password";
      const passwordField = withPassword ? { password: PASSWORD } : {};

      // Document link.
      const { data: doc, error } = await db()
        .from("documents")
        .insert({
          workspace_id: workspaceId,
          created_by: ownerId,
          title: uniqueName("Round 7 document"),
          file_type: "pdf",
          size_bytes: pdfBytes.length,
          storage_path: pdfPath,
          conversion_status: "completed",
        })
        .select("id")
        .single();
      if (error || !doc) throw new Error(error?.message ?? "no document");
      const docLink = await insertLink({
        workspace_id: workspaceId,
        document_id: doc.id,
        created_by: ownerId,
        name: uniqueName("Round 7 document link"),
        apply_watermark: false,
        can_download: true,
        comments_enabled: true,
        // Commenting needs a verified email.
        email_verification: true,
        ...(withPassword ? { password_hash: passwordHash } : {}),
      });
      const target = { linkId: docLink.id, documentId: doc.id };
      const viewer = await browser.newContext();
      const stranger = await browser.newContext();
      try {
        await verifyPublicDocumentEmail({
          request: viewer.request,
          ...target,
          email: uniqueEmail("round7-viewer"),
        });
        ok(
          `document (${tag}) resolve`,
          await post(viewer.request, "/api/public/links/resolve", {
            ...target,
            ...passwordField,
          }),
        );
        facts.push(
          `document (${tag}) cookie kind ${await accessCookieKind(viewer)}`,
        );
        const fileUrl = `/api/public/links/file?${new URLSearchParams(target)}`;
        const file = await viewer.request.get(fileUrl, { maxRedirects: 0 });
        ok(`document (${tag}) file`, {
          status: file.status(),
          body: {},
        });
        ok(
          `document (${tag}) signed-url`,
          await post(viewer.request, "/api/public/links/signed-url", {
            ...target,
            variant: "original",
          }),
        );
        ok(
          `document (${tag}) download`,
          await post(viewer.request, "/api/public/links/download", target),
        );
        ok(
          `document (${tag}) watermark`,
          await post(viewer.request, "/api/public/links/watermark", target),
        );
        ok(
          `document (${tag}) events`,
          await post(viewer.request, "/api/public/events", {
            kind: "event",
            linkId: docLink.id,
            resourceId: doc.id,
            resourceType: "document",
            event: "view",
            sessionId: randomUUID(),
          }),
        );
        ok(
          `document (${tag}) comment`,
          await post(viewer.request, "/api/public/comments/thread", {
            ...target,
            pageNumber: 1,
            anchor: { rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] },
            body: "Round 7 comment",
          }),
        );
        const listed = await viewer.request.get(
          `/api/public/comments/threads?${new URLSearchParams(target)}`,
        );
        ok(`document (${tag}) comments list`, {
          status: listed.status(),
          body: {},
        });
        // Control: a browser without the cookie gets no file.
        const strangerFile = await stranger.request.get(fileUrl, {
          maxRedirects: 0,
        });
        facts.push(
          `document (${tag}) file without the cookie ${strangerFile.status()}`,
        );
        expect(strangerFile.status(), "no cookie, no file").toBeGreaterThan(
          399,
        );
        // A viewer still holding a cookie from the released code (no
        // `kind`, the same fields, the same password stamp) is not locked
        // out; the same cookie under an old password is refused.
        const cookieSecret =
          process.env.COOKIE_SECRET ??
          readFileSync(".env.local", "utf8").match(
            /^COOKIE_SECRET=["']?([^"'\n]+)/m,
          )?.[1];
        expect(cookieSecret, "the server's cookie secret").toBeTruthy();
        const releasedCookie = (hash: string | null) => {
          const payload = JSON.stringify({
            resourceType: "document",
            resourceId: doc.id,
            linkId: docLink.id,
            passwordStamp: hash
              ? createHmac("sha256", cookieSecret!)
                  .update(`link-password:${hash}`)
                  .digest("base64url")
              : null,
            exp: Date.now() + 10 * 60_000,
          });
          const signature = createHmac("sha256", cookieSecret!)
            .update(payload)
            .digest("base64url");
          return `${Buffer.from(payload).toString("base64url")}.${signature}`;
        };
        const accessName = `dk_acc_document_${doc.id}_${docLink.id}`;
        const emailCookie = (await viewer.cookies()).find((cookie) =>
          cookie.name.startsWith(`dk_ev_document_${doc.id}`),
        );
        const domain = new URL(getE2EEnv().PLAYWRIGHT_BASE_URL).hostname;
        const holder = await browser.newContext();
        try {
          await holder.addCookies([
            {
              name: accessName,
              value: releasedCookie(withPassword ? passwordHash : null),
              domain,
              path: "/",
            },
            ...(emailCookie ? [emailCookie] : []),
          ]);
          const held = await holder.request.get(fileUrl, { maxRedirects: 0 });
          facts.push(
            `document (${tag}) file with a released-code cookie ${held.status()}`,
          );
          expect(
            held.status(),
            "a released-code cookie still opens it",
          ).toBeLessThan(400);
          if (withPassword) {
            await holder.addCookies([
              {
                name: accessName,
                value: releasedCookie(await bcrypt.hash("another", 10)),
                domain,
                path: "/",
              },
            ]);
            const stale = await holder.request.get(fileUrl, {
              maxRedirects: 0,
            });
            facts.push(
              `document (${tag}) file with a released-code cookie for another password ${stale.status()}`,
            );
            expect(
              stale.status(),
              "the password stamp rule holds",
            ).toBeGreaterThan(399);
          }
        } finally {
          await holder.close();
        }
      } finally {
        await viewer.close();
        await stranger.close();
      }

      // Room link, with a background ZIP.
      const room = await insertDataRoom({
        workspaceId,
        userId: ownerId,
        name: uniqueName(`Round 7 room ${tag}`),
      });
      await insertDocumentRows({
        workspaceId,
        ownerId,
        dataRoomId: room.id,
        storagePath: pdfPath,
        count: 2,
        sizeBytes: () => pdfBytes.length,
      });
      const { data: roomDocs } = await db()
        .from("documents")
        .select("id")
        .eq("data_room_id", room.id);
      const roomDocumentId = roomDocs![0].id;
      const link = await insertLink({
        workspace_id: workspaceId,
        data_room_id: room.id,
        created_by: ownerId,
        name: uniqueName("Round 7 room link"),
        apply_watermark: false,
        can_download: true,
        ...(withPassword ? { password_hash: passwordHash } : {}),
      });
      const roomTarget = { linkId: link.id, dataRoomId: room.id };
      const fileTarget = { ...roomTarget, documentId: roomDocumentId };
      const roomViewer = await browser.newContext();
      const roomStranger = await browser.newContext();
      try {
        ok(
          `room (${tag}) resolve`,
          await post(roomViewer.request, "/api/public/links/resolve", {
            ...roomTarget,
            ...passwordField,
          }),
        );
        ok(
          `room (${tag}) resolve a file`,
          await post(
            roomViewer.request,
            "/api/public/links/resolve",
            fileTarget,
          ),
        );
        facts.push(
          `room (${tag}) cookie kind ${await accessCookieKind(roomViewer)}`,
        );
        const roomFileUrl = `/api/public/links/file?${new URLSearchParams(fileTarget)}`;
        const roomFile = await roomViewer.request.get(roomFileUrl, {
          maxRedirects: 0,
        });
        ok(`room (${tag}) file`, { status: roomFile.status(), body: {} });
        ok(
          `room (${tag}) signed-url`,
          await post(roomViewer.request, "/api/public/links/signed-url", {
            ...fileTarget,
            variant: "original",
          }),
        );
        ok(
          `room (${tag}) download`,
          await post(
            roomViewer.request,
            "/api/public/links/download",
            fileTarget,
          ),
        );
        ok(
          `room (${tag}) download-merged`,
          await post(
            roomViewer.request,
            "/api/public/links/download-merged",
            roomTarget,
            120_000,
          ),
        );
        ok(
          `room (${tag}) download-zip`,
          await post(
            roomViewer.request,
            "/api/public/links/download-zip",
            { ...roomTarget, scope: "room" },
            120_000,
          ),
        );
        ok(
          `room (${tag}) watermark`,
          await post(
            roomViewer.request,
            "/api/public/links/watermark",
            fileTarget,
          ),
        );
        ok(
          `room (${tag}) events`,
          await post(roomViewer.request, "/api/public/events", {
            kind: "event",
            linkId: link.id,
            resourceId: roomDocumentId,
            resourceType: "document",
            documentId: roomDocumentId,
            event: "view",
            sessionId: randomUUID(),
          }),
        );
        const strangerRoomFile = await roomStranger.request.get(roomFileUrl, {
          maxRedirects: 0,
        });
        facts.push(
          `room (${tag}) file without the cookie ${strangerRoomFile.status()}`,
        );
        expect(strangerRoomFile.status(), "no cookie, no file").toBeGreaterThan(
          399,
        );
        if (!BACKGROUND_JOBS_OFF) {
          const requested = await post(
            roomViewer.request,
            "/api/public/links/room-zip/request",
            { ...roomTarget, scope: "room" },
          );
          ok(`room (${tag}) background ZIP request`, requested);
          const jobId = (requested.body.job as { jobId: string }).jobId;
          const run = await runJobsUntilSettled(roomViewer.request, jobId);
          facts.push(`room (${tag}) background ZIP job ${run.status}`);
          expect(run.status, "the job's step check accepts its cookie").toBe(
            "succeeded",
          );
          const zip = await post(
            roomViewer.request,
            "/api/public/links/room-zip/file",
            { ...roomTarget, jobId },
          );
          ok(`room (${tag}) background ZIP file`, zip);
        }
      } finally {
        await roomViewer.close();
        await roomStranger.close();
      }
    }
    console.log(`[fact] round 7 viewer flows: ${facts.join("; ")}`);
  });

  test("100 files download at once; 101 offer one background ZIP that holds every file", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const viewer = await browser.newContext();
    try {
      const atLimit = await roomLink(uniqueName("100 files"), DIRECT_MAX_FILES);
      await enterRoom(viewer.request, atLimit.link.id, atLimit.room.id);
      const direct = await viewer.request.post(
        "/api/public/links/download-zip",
        {
          data: {
            linkId: atLimit.link.id,
            dataRoomId: atLimit.room.id,
            scope: "room",
          },
        },
      );
      expect(direct.status()).toBe(200);
      const directFiles = Object.keys(unzipSync(await direct.body())).filter(
        (name) => !name.endsWith("/"),
      );
      expect(directFiles).toHaveLength(DIRECT_MAX_FILES);

      const over = await roomLink(
        uniqueName("101 files"),
        DIRECT_MAX_FILES + 1,
      );
      await enterRoom(viewer.request, over.link.id, over.room.id);
      const refused = await post(
        viewer.request,
        "/api/public/links/download-zip",
        {
          linkId: over.link.id,
          dataRoomId: over.room.id,
          scope: "room",
        },
      );
      expect([refused.status, refused.code]).toEqual([413, "ZIP_TOO_LARGE"]);
      if (BACKGROUND_JOBS_OFF) {
        // The switch turned off: no background ZIP is offered or made.
        expect(refused.body.backgroundZip).toBe("unavailable");
        const off = await post(
          viewer.request,
          "/api/public/links/room-zip/request",
          { linkId: over.link.id, dataRoomId: over.room.id, scope: "room" },
        );
        expect([off.status, off.code]).toEqual([
          503,
          "ROOM_ZIP_BACKGROUND_UNAVAILABLE",
        ]);
        return;
      }
      expect(refused.body.backgroundZip).toBe("available");

      const requested = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: over.link.id, dataRoomId: over.room.id, scope: "room" },
      );
      expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(
        300,
      );
      const job = requested.body.job as { jobId: string; state: string };
      expect(job.state).toBe("preparing");

      // Asking again returns the same job.
      const again = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: over.link.id, dataRoomId: over.room.id, scope: "room" },
      );
      expect((again.body.job as { jobId: string }).jobId).toBe(job.jobId);

      const early = await post(
        viewer.request,
        "/api/public/links/room-zip/file",
        {
          linkId: over.link.id,
          dataRoomId: over.room.id,
          jobId: job.jobId,
        },
      );
      expect([early.status, early.code]).toEqual([409, "ROOM_ZIP_NOT_READY"]);

      expect(
        (await runJobsUntilSettled(viewer.request, job.jobId)).status,
      ).toBe("succeeded");
      const status = await post(
        viewer.request,
        "/api/public/links/room-zip/status",
        { linkId: over.link.id, dataRoomId: over.room.id, jobId: job.jobId },
      );
      const view = status.body.job as {
        state: string;
        done: number;
        total: number;
      };
      expect([view.state, view.done, view.total]).toEqual([
        "ready",
        DIRECT_MAX_FILES + 1,
        DIRECT_MAX_FILES + 1,
      ]);

      // Another viewer of the same link cannot fetch this viewer's archive.
      const stranger = await browser.newContext();
      try {
        await enterRoom(stranger.request, over.link.id, over.room.id);
        const theirs = await post(
          stranger.request,
          "/api/public/links/room-zip/file",
          { linkId: over.link.id, dataRoomId: over.room.id, jobId: job.jobId },
        );
        expect(theirs.status).toBe(404);
      } finally {
        await stranger.close();
      }

      const file = await post(
        viewer.request,
        "/api/public/links/room-zip/file",
        {
          linkId: over.link.id,
          dataRoomId: over.room.id,
          jobId: job.jobId,
        },
      );
      expect(file.status).toBe(200);
      const archive = await viewer.request.get(String(file.body.url));
      expect(archive.status()).toBe(200);
      const entries = unzipSync(await archive.body());
      const files = Object.entries(entries).filter(
        ([name]) => !name.endsWith("/"),
      );
      expect(files).toHaveLength(DIRECT_MAX_FILES + 1);
      expect(Buffer.from(files[0][1]).equals(Buffer.from(pdfBytes))).toBe(true);
    } finally {
      await viewer.close();
    }
  });

  // Fix round 9, finding 2: on staging a room ZIP stayed at 0 of 102 until
  // an operator ran the jobs by hand. The hosted chain is the minute cron
  // job, then the `lifecycle-email-worker` function, then a POST to the jobs
  // route WITHOUT `wait`, which answers 202 and works after the response.
  // Every other test here ticks with `wait: true`. These ones use only the
  // hosted tick: by default the test sends that same POST (the function's
  // body is `{}`); with DOCKOSHA_E2E_JOBS_TICK=cron it sends nothing and waits
  // for the cron job, the locally served function and the route to do it.
  const CRON_TICK = process.env.DOCKOSHA_E2E_JOBS_TICK === "cron";
  const hostedTicker = async (request: APIRequestContext) => {
    let authorization = "";
    let posts = 0;
    const tick = async () => {
      if (CRON_TICK) return;
      if (!authorization) {
        for (const secret of processorSecrets()) {
          const res = await request.post("/api/internal/jobs/process", {
            headers: { authorization: `Bearer ${secret}` },
            data: {},
          });
          posts += 1;
          if (res.status() === 202) {
            expect(await res.json()).toEqual({ ok: true, accepted: true });
            authorization = `Bearer ${secret}`;
            return;
          }
        }
        expect(authorization, "a processor secret the server accepts").not.toBe(
          "",
        );
      }
      const res = await request.post("/api/internal/jobs/process", {
        headers: { authorization },
        data: {},
      });
      posts += 1;
      expect(res.status(), "the hosted tick answers 202 at once").toBe(202);
    };
    return { tick, posts: () => posts };
  };
  type HostedJob = { status: string; last_error_code: string | null };
  const hostedJob = async (jobId: string): Promise<HostedJob> =>
    (
      await db()
        .from("background_jobs" as never)
        .select("status, last_error_code")
        .eq("id", jobId)
        .single()
    ).data as unknown as HostedJob;
  /** Drives the hosted tick until the job leaves queued and running. */
  const settleOnHostedTick = async (
    request: APIRequestContext,
    jobId: string,
  ): Promise<{ job: HostedJob; posts: number; seconds: number }> => {
    const ticker = await hostedTicker(request);
    const started = Date.now();
    let job: HostedJob = { status: "", last_error_code: null };
    await expect
      .poll(
        async () => {
          await ticker.tick();
          job = await hostedJob(jobId);
          return job.status;
        },
        {
          timeout: CRON_TICK ? 300_000 : 180_000,
          intervals: CRON_TICK ? [5_000] : [2_000],
        },
      )
      .not.toMatch(/^(queued|running)$/);
    const seconds = Math.round((Date.now() - started) / 1000);
    console.log(
      `[fact] job ${jobId}: ${job.status} (${job.last_error_code ?? "no error"}) after ${seconds} s, ${CRON_TICK ? "cron chain only, no POST from the test" : `${ticker.posts()} POSTs without wait`}`,
    );
    return { job, posts: ticker.posts(), seconds };
  };

  test("round 9: a 102-file room ZIP with nested folders reaches Ready on the hosted tick alone (no wait, no run now)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(420_000);
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Hosted tick"),
    });
    const folderA = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Alpha",
      dataRoomId: room.id,
    });
    const folderB = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Beta",
      dataRoomId: room.id,
      parentFolderId: folderA.id,
    });
    const folderC = await insertFolder({
      workspaceId,
      userId: ownerId,
      name: "Gamma",
      dataRoomId: room.id,
    });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: pdfPath,
      count: DIRECT_MAX_FILES,
      sizeBytes: () => pdfBytes.byteLength,
    });
    for (const [folderId, title] of [
      [folderB.id, "deep.pdf"],
      [folderC.id, "side.pdf"],
    ] as const) {
      const { error } = await db().from("documents").insert({
        workspace_id: workspaceId,
        created_by: ownerId,
        data_room_id: room.id,
        folder_id: folderId,
        title,
        file_type: "pdf",
        size_bytes: pdfBytes.byteLength,
        storage_path: pdfPath,
        conversion_status: "completed",
      });
      if (error) throw new Error(error.message);
    }
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Hosted tick link"),
      apply_watermark: false,
      can_download: true,
    });
    const viewer = await browser.newContext();
    try {
      await enterRoom(viewer.request, link.id, room.id);
      const requested = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: link.id, dataRoomId: room.id, scope: "room" },
      );
      expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(
        300,
      );
      const job = requested.body.job as { jobId: string; total: number };
      expect(job.total).toBe(DIRECT_MAX_FILES + 2);

      const settled = await settleOnHostedTick(viewer.request, job.jobId);
      expect(settled.job.status).toBe("succeeded");
      const status = await post(
        viewer.request,
        "/api/public/links/room-zip/status",
        { linkId: link.id, dataRoomId: room.id, jobId: job.jobId },
      );
      const view = status.body.job as {
        state: string;
        done: number;
        total: number;
      };
      expect([view.state, view.done, view.total]).toEqual([
        "ready",
        DIRECT_MAX_FILES + 2,
        DIRECT_MAX_FILES + 2,
      ]);
      const file = await post(
        viewer.request,
        "/api/public/links/room-zip/file",
        {
          linkId: link.id,
          dataRoomId: room.id,
          jobId: job.jobId,
        },
      );
      expect(file.status).toBe(200);
      const archive = await viewer.request.get(String(file.body.url));
      expect(archive.status()).toBe(200);
      const bytes = await archive.body();
      const entries = unzipSync(bytes);
      const names = Object.keys(entries).filter((name) => !name.endsWith("/"));
      console.log(
        `[fact] hosted-tick archive: ${names.length} files; nested: ${names.filter((name) => name.includes("/")).join(", ")}`,
      );
      expect(names).toHaveLength(DIRECT_MAX_FILES + 2);
      // unzipSync keys entries by name, so a repeated name would collapse.
      // The central directory's own count must equal the distinct names.
      const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      expect(
        eocd,
        "the archive has an end-of-central-directory record",
      ).toBeGreaterThan(0);
      expect(bytes.readUInt16LE(eocd + 10), "no repeated entry names").toBe(
        Object.keys(entries).length,
      );
      expect(
        names.filter((name) => name.endsWith("Alpha/Beta/deep.pdf")),
      ).toHaveLength(1);
      expect(
        names.filter((name) => name.endsWith("Gamma/side.pdf")),
      ).toHaveLength(1);
      for (const name of names) {
        expect(
          Buffer.from(entries[name]).equals(Buffer.from(pdfBytes)),
          name,
        ).toBe(true);
      }
    } finally {
      await viewer.close();
    }
  });

  test("round 9: on the hosted tick, a pending ZIP gives no archive once downloads stop or an IP watermark is required", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(420_000);
    for (const [label, change, code] of [
      ["downloads turned off", { can_download: false }, "access_revoked"],
      [
        "an IP watermark turned on",
        { apply_watermark: true, dynamic_watermark_ip: true },
        "watermark_failed",
      ],
    ] as const) {
      // The owner changes the link while the archive is still pending. With
      // the cron tick a minute boundary can fall between the request and the
      // change, and a claim there would test nothing: the job must still be
      // queued with no attempt after the change, or the setup starts again
      // on a new room (at most three times).
      let room: { id: string } | undefined;
      let link: { id: string } | undefined;
      let viewer: BrowserContext | undefined;
      let jobId = "";
      for (let setup = 1; setup <= 3 && !jobId; setup += 1) {
        await viewer?.close();
        ({ room, link } = await roomLink(
          uniqueName(`Pending ${label}`),
          DIRECT_MAX_FILES + 2,
        ));
        viewer = await browser.newContext();
        await enterRoom(viewer.request, link.id, room.id);
        const requested = await post(
          viewer.request,
          "/api/public/links/room-zip/request",
          { linkId: link.id, dataRoomId: room.id, scope: "room" },
        );
        expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(
          300,
        );
        const candidate = (requested.body.job as { jobId: string }).jobId;
        const { error } = await db()
          .from("links")
          .update(change)
          .eq("id", link.id);
        if (error) throw new Error(error.message);
        const { data: row } = await db()
          .from("background_jobs" as never)
          .select("status, attempts")
          .eq("id", candidate)
          .single();
        const state = row as unknown as { status: string; attempts: number };
        if (state.status === "queued" && state.attempts === 0) {
          jobId = candidate;
        } else {
          console.log(
            `[fact] ${label}: setup ${setup} was claimed before the change (${state.status}, ${state.attempts} attempts); starting again`,
          );
        }
      }
      expect(jobId, `${label}: a job still pending after the change`).not.toBe(
        "",
      );
      try {
        const settled = await settleOnHostedTick(viewer!.request, jobId);
        expect(
          [settled.job.status, settled.job.last_error_code],
          label,
        ).toEqual(["dead", code]);
        const status = await post(
          viewer!.request,
          "/api/public/links/room-zip/status",
          { linkId: link!.id, dataRoomId: room!.id, jobId },
        );
        console.log(
          `[fact] ${label}: status ${status.status} ${JSON.stringify(status.body)}`,
        );
        expect(
          (status.body.job as { state?: string } | undefined)?.state,
          label,
        ).not.toBe("ready");
        const file = await post(
          viewer!.request,
          "/api/public/links/room-zip/file",
          {
            linkId: link!.id,
            dataRoomId: room!.id,
            jobId,
          },
        );
        expect(file.status, `${label}: no archive`).not.toBe(200);
        expect(file.body.url, `${label}: no archive URL`).toBeUndefined();
        const { data: record } = await db()
          .from("room_zip_jobs" as never)
          .select("status, storage_key")
          .eq("job_id", jobId)
          .single();
        const zip = record as unknown as {
          status: string;
          storage_key: string | null;
        };
        expect(
          [zip.status, zip.storage_key],
          `${label}: no stored archive`,
        ).toEqual(["failed", null]);
      } finally {
        await viewer?.close();
      }
    }
  });

  test("the file ceiling: exactly 20,000 files is accepted, 20,001 is refused", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(900_000);
    const viewer = await browser.newContext();
    const jobs: string[] = [];
    try {
      const atLimit = await roomLink(
        uniqueName("20000 files"),
        BACKGROUND_MAX_FILES,
      );
      await enterRoom(viewer.request, atLimit.link.id, atLimit.room.id);
      const direct = await post(
        viewer.request,
        "/api/public/links/download-zip",
        {
          linkId: atLimit.link.id,
          dataRoomId: atLimit.room.id,
          scope: "room",
        },
      );
      expect([direct.status, direct.code]).toEqual([413, "ZIP_TOO_LARGE"]);
      const accepted = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: atLimit.link.id, dataRoomId: atLimit.room.id, scope: "room" },
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBeLessThan(300);
      const job = accepted.body.job as { jobId: string; total: number };
      jobs.push(job.jobId);
      expect(job.total).toBe(BACKGROUND_MAX_FILES);

      // One more file in the same room.
      await insertDocumentRows({
        workspaceId,
        ownerId,
        dataRoomId: atLimit.room.id,
        storagePath: pdfPath,
        count: 1,
        sizeBytes: () => 64,
      });
      // The viewer who is already in asks again. A new viewer cannot get
      // in: the room page itself lists every file (recorded below).
      const refused = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: atLimit.link.id, dataRoomId: atLimit.room.id, scope: "room" },
      );
      const directOver = await post(
        viewer.request,
        "/api/public/links/download-zip",
        { linkId: atLimit.link.id, dataRoomId: atLimit.room.id, scope: "room" },
      );
      // The team's own room ZIP routes, signed in as the owner.
      // The route may run for up to 300 s (its maxDuration); the time it
      // takes to refuse is recorded.
      const memberStarted = Date.now();
      const memberDirect = await post(
        ownerContext!.request,
        "/api/data-rooms/download-zip",
        { dataRoomId: atLimit.room.id, scope: "room" },
        300_000,
      );
      console.log(
        `[fact] team direct ZIP of 20,001 files answered ${memberDirect.status} after ${Math.round((Date.now() - memberStarted) / 1000)} s`,
      );
      const memberBackground = await post(
        ownerContext!.request,
        "/api/data-rooms/room-zip/request",
        { dataRoomId: atLimit.room.id, scope: "room" },
      );
      const memberJob = memberBackground.body.job as
        { jobId?: string } | undefined;
      if (memberJob?.jobId) jobs.push(memberJob.jobId);
      const newViewer = await browser.newContext();
      let resolved: Answer;
      let viewerRoomPage: Answer;
      try {
        resolved = await post(newViewer.request, "/api/public/links/resolve", {
          linkId: atLimit.link.id,
          dataRoomId: atLimit.room.id,
        });
        viewerRoomPage = await post(
          viewer.request,
          "/api/public/links/resolve",
          { linkId: atLimit.link.id, dataRoomId: atLimit.room.id },
        );
        console.log(
          `[fact] 20,001 files: background ${refused.status} ${refused.code ?? ""}; direct ${directOver.status} ${directOver.code ?? ""} ${String(directOver.body.backgroundZip)}; new viewer resolve ${resolved.status} ${resolved.code ?? ""}; signed-in viewer resolve ${viewerRoomPage.status} ${viewerRoomPage.code ?? ""}; member direct ${memberDirect.status} ${memberDirect.code ?? ""} ${String(memberDirect.body.backgroundZip)}; member background ${memberBackground.status} ${memberBackground.code ?? ""}`,
        );
      } finally {
        await newViewer.close();
      }
      expect([refused.status, refused.code]).toEqual([
        413,
        "ROOM_ZIP_TOO_MANY_FILES",
      ]);
      expect(refused.body.maxFiles).toBe(BACKGROUND_MAX_FILES);
      // The viewer is told the direct ZIP is too large, not shown an error,
      // and why a background ZIP cannot help (fix B3).
      expect([directOver.status, directOver.code]).toEqual([
        413,
        "ZIP_TOO_LARGE",
      ]);
      expect(directOver.body.backgroundZip).toBe("too_many_files");
      expect(directOver.body.maxFiles).toBe(BACKGROUND_MAX_FILES);
      expect(directOver.body.error).toBe(refused.body.error);
      // The room itself still opens, for a new viewer and one already in.
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(viewerRoomPage.status, JSON.stringify(viewerRoomPage.body)).toBe(
        200,
      );
      // The team's routes give the same answers.
      expect([memberDirect.status, memberDirect.body.backgroundZip]).toEqual([
        413,
        "too_many_files",
      ]);
      expect([memberBackground.status, memberBackground.code]).toEqual([
        413,
        "ROOM_ZIP_TOO_MANY_FILES",
      ]);
    } finally {
      await viewer.close();
      if (jobs.length) {
        await db()
          .from("background_jobs" as never)
          .delete()
          .in("id", jobs);
      }
    }
  });

  test("the team's direct ZIP answers only members who may open the room", async ({
    browser,
  }) => {
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("team ZIP access"),
    });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: pdfPath,
      count: 2,
      sizeBytes: () => pdfBytes.byteLength,
    });
    const directZip = async (request: APIRequestContext) => {
      const answer = await request.post("/api/data-rooms/download-zip", {
        data: { dataRoomId: room.id, scope: "room" },
      });
      return [answer.status(), answer.headers()["content-type"] ?? ""] as const;
    };
    const guest = await browser.newContext();
    const outsider = await browser.newContext();
    const member = await browser.newContext();
    try {
      expect((await directZip(guest.request))[0]).toBe(401);

      // The owner of another workspace.
      await provisionCoreWorkspace(await outsider.newPage());
      expect((await directZip(outsider.request))[0]).toBe(404);

      // A member of this workspace with no data room access.
      const email = uniqueEmail("zip-member");
      const { userId } = await addRestrictedMember({ workspaceId, email });
      await signInWithEmailOtp(await member.newPage(), { email });
      expect((await directZip(member.request))[0]).toBe(404);

      // The same member once this room is shared with them.
      const { error: granted } = await db().from("data_room_members").insert({
        workspace_id: workspaceId,
        data_room_id: room.id,
        user_id: userId,
        access_level: "viewer",
      });
      expect(granted).toBeNull();
      const [status, type] = await directZip(member.request);
      expect([status, type]).toEqual([200, "application/zip"]);

      // And after it is taken away again.
      const { error: removed } = await db()
        .from("data_room_members")
        .delete()
        .eq("data_room_id", room.id)
        .eq("user_id", userId);
      expect(removed).toBeNull();
      expect((await directZip(member.request))[0]).toBe(404);
    } finally {
      await Promise.all([guest.close(), outsider.close(), member.close()]);
    }
  });

  test("the size ceiling: exactly 10 GiB is accepted, one byte more is refused", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(300_000);
    const viewer = await browser.newContext();
    const jobs: string[] = [];
    try {
      // 101 files so the direct download is refused; sizes add up exactly.
      const count = DIRECT_MAX_FILES + 1;
      const each = Math.floor(BACKGROUND_MAX_BYTES / count);
      const last = BACKGROUND_MAX_BYTES - each * (count - 1);
      const room = await insertDataRoom({
        workspaceId,
        userId: ownerId,
        name: uniqueName("10 GiB"),
      });
      await insertDocumentRows({
        workspaceId,
        ownerId,
        dataRoomId: room.id,
        storagePath: pdfPath,
        count,
        sizeBytes: (index) => (index === count - 1 ? last : each),
      });
      const link = await insertLink({
        workspace_id: workspaceId,
        data_room_id: room.id,
        created_by: ownerId,
        name: uniqueName("10 GiB link"),
        apply_watermark: false,
        can_download: true,
      });
      await enterRoom(viewer.request, link.id, room.id);
      const accepted = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: link.id, dataRoomId: room.id, scope: "room" },
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBeLessThan(300);
      jobs.push((accepted.body.job as { jobId: string }).jobId);

      const { error } = await db()
        .from("documents")
        .update({ size_bytes: last + 1 })
        .eq("data_room_id", room.id)
        .eq("size_bytes", last)
        .select("id");
      expect(error).toBeNull();
      const other = await browser.newContext();
      try {
        await enterRoom(other.request, link.id, room.id);
        const refused = await post(
          other.request,
          "/api/public/links/room-zip/request",
          { linkId: link.id, dataRoomId: room.id, scope: "room" },
        );
        expect([refused.status, refused.code]).toEqual([
          413,
          "ROOM_ZIP_TOO_MANY_BYTES",
        ]);
        expect(refused.body.maxBytes).toBe(BACKGROUND_MAX_BYTES);
      } finally {
        await other.close();
      }
    } finally {
      await viewer.close();
      if (jobs.length) {
        await db()
          .from("background_jobs" as never)
          .delete()
          .in("id", jobs);
      }
    }
  });
  test("a link that stamps the viewer's IP refuses the background ZIP and says why (decision 4)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("IP mark"),
    });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: pdfPath,
      count: DIRECT_MAX_FILES + 1,
      sizeBytes: () => 64,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("IP mark link"),
      apply_watermark: true,
      dynamic_watermark_ip: true,
      can_download: true,
    });
    const viewer = await browser.newContext();
    try {
      await enterRoom(viewer.request, link.id, room.id);
      const direct = await post(
        viewer.request,
        "/api/public/links/download-zip",
        {
          linkId: link.id,
          dataRoomId: room.id,
          scope: "room",
        },
      );
      expect([direct.status, direct.code, direct.body.backgroundZip]).toEqual([
        413,
        "ZIP_TOO_LARGE",
        "ip_watermark",
      ]);
      const refused = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: link.id, dataRoomId: room.id, scope: "room" },
      );
      expect([refused.status, refused.code]).toEqual([
        409,
        "ROOM_ZIP_IP_WATERMARK",
      ]);
      expect(String(refused.body.error)).toMatch(/IP/);
    } finally {
      await viewer.close();
    }
  });
  // The default makes a ZIP just over 500 MiB. Set GROUND_FLOOR_BIG_ZIP_MIB
  // (for example 4700) for an archive past the 4 GiB ZIP64 boundary.
  test("a room over 500 MiB yields one readable ZIP (task 16)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const totalMiB = Number(process.env.GROUND_FLOOR_BIG_ZIP_MIB ?? "540");
    const fileMiB = 90;
    const count = Math.ceil(totalMiB / fileMiB);
    test.setTimeout(Math.max(600_000, count * 60_000));
    const fileBytes = randomBytes(fileMiB * 1024 * 1024);
    const fileHash = createHash("sha256").update(fileBytes).digest("hex");
    const bigPath = `${workspaceId}/ground-floor-zip/big-${randomUUID()}.bin`;
    await putTestObject(
      { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: bigPath },
      fileBytes,
    );
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Big room"),
    });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: bigPath,
      count,
      sizeBytes: () => fileBytes.byteLength,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Big room link"),
      apply_watermark: false,
      can_download: true,
    });
    const viewer = await browser.newContext();
    const archivePath = testInfo.outputPath("room.zip");
    try {
      await enterRoom(viewer.request, link.id, room.id);
      const direct = await post(
        viewer.request,
        "/api/public/links/download-zip",
        {
          linkId: link.id,
          dataRoomId: room.id,
          scope: "room",
        },
      );
      expect([direct.status, direct.code, direct.body.backgroundZip]).toEqual([
        413,
        "ZIP_TOO_LARGE",
        "available",
      ]);
      const requested = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: link.id, dataRoomId: room.id, scope: "room" },
      );
      expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(
        300,
      );
      const jobId = (requested.body.job as { jobId: string }).jobId;
      const started = Date.now();
      const run = await runJobsUntilSettled(
        viewer.request,
        jobId,
        Math.max(540_000, count * 50_000),
      );
      expect(run.status).toBe("succeeded");
      const file = await post(
        viewer.request,
        "/api/public/links/room-zip/file",
        {
          linkId: link.id,
          dataRoomId: room.id,
          jobId,
        },
      );
      expect(file.status).toBe(200);
      const response = await fetch(String(file.body.url));
      expect(response.status).toBe(200);
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream),
        createWriteStream(archivePath),
      );
      const check = JSON.parse(
        execFileSync("python3", ["-I", "-c", ZIP_CHECK, archivePath], {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
        }),
      ) as {
        bad: string | null;
        files: number;
        sizes: number[];
        zip64: boolean;
      };
      console.log(
        `[fact] big ZIP: ${count} files of ${fileMiB} MiB (${count * fileMiB} MiB), ${run.ticks} job ticks, ${Math.round((Date.now() - started) / 1000)} s, zip64 ${check.zip64}`,
      );
      expect(check).toEqual({
        bad: null,
        files: count,
        sizes: [fileBytes.byteLength],
        zip64: count * fileBytes.byteLength >= 0xffffffff,
      });
      // One entry's bytes match the stored file exactly.
      const firstEntry = execFileSync(
        "python3",
        [
          "-I",
          "-c",
          "import hashlib,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nn=[i for i in z.namelist() if not i.endswith('/')][-1]\nprint(hashlib.sha256(z.read(n)).hexdigest())",
          archivePath,
        ],
        { encoding: "utf8" },
      ).trim();
      expect(firstEntry).toBe(fileHash);
    } finally {
      rmSync(archivePath, { force: true });
      await viewer.close();
    }
  });
  // Task 10 and 16: a long job resumes from saved progress. Short ticks make
  // the writer stop and save part-way several times; the archive must still
  // be complete and byte-exact.
  test("a ZIP written across several short steps resumes from saved progress (tasks 10 and 16)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    const fileMiB = 90;
    // Six files of 90 MiB: over 500 MiB, so the direct ZIP is refused.
    const count = 6;
    const fileBytes = randomBytes(fileMiB * 1024 * 1024);
    const fileHash = createHash("sha256").update(fileBytes).digest("hex");
    const bigPath = `${workspaceId}/ground-floor-zip/resume-${randomUUID()}.bin`;
    await putTestObject(
      { logicalBucket: DATA_ROOM_STORAGE_BUCKET_NAME, path: bigPath },
      fileBytes,
    );
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Resume room"),
    });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: bigPath,
      count,
      sizeBytes: () => fileBytes.byteLength,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Resume link"),
      apply_watermark: false,
      can_download: true,
    });
    const viewer = await browser.newContext();
    const archivePath = testInfo.outputPath("resume.zip");
    try {
      await enterRoom(viewer.request, link.id, room.id);
      const requested = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: link.id, dataRoomId: room.id, scope: "room" },
      );
      expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(
        300,
      );
      const jobId = (requested.body.job as { jobId: string }).jobId;
      // A 9 s tick leaves about 1 s of writing after the 8 s save reserve.
      const run = await runJobsUntilSettled(
        viewer.request,
        jobId,
        540_000,
        9_000,
      );
      const { data: jobRow } = await db()
        .from("background_jobs" as never)
        .select("status, steps, attempts, last_error_code")
        .eq("id", jobId)
        .single();
      const job = jobRow as unknown as {
        status: string;
        steps: number;
        attempts: number;
        last_error_code: string | null;
      };
      console.log(
        `[fact] resumed ZIP: ${count} x ${fileMiB} MiB, ${run.ticks} ticks, job steps ${job.steps}, attempts ${job.attempts}, last error ${job.last_error_code ?? "none"}`,
      );
      expect(run.status).toBe("succeeded");
      expect(
        job.steps,
        "the archive was written in more than one step",
      ).toBeGreaterThan(1);
      const file = await post(
        viewer.request,
        "/api/public/links/room-zip/file",
        { linkId: link.id, dataRoomId: room.id, jobId },
      );
      expect(file.status, JSON.stringify(file.body)).toBe(200);
      const response = await fetch(String(file.body.url));
      expect(response.status).toBe(200);
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream),
        createWriteStream(archivePath),
      );
      const check = JSON.parse(
        execFileSync("python3", ["-I", "-c", ZIP_CHECK, archivePath], {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
        }),
      ) as { bad: string | null; files: number; sizes: number[] };
      expect([check.bad, check.files, check.sizes]).toEqual([
        null,
        count,
        [fileBytes.byteLength],
      ]);
      const hashes = execFileSync(
        "python3",
        [
          "-I",
          "-c",
          "import hashlib,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nprint(' '.join(sorted({hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist() if not n.endswith('/')})))",
          archivePath,
        ],
        { encoding: "utf8" },
      ).trim();
      expect(hashes, "every entry matches the stored file").toBe(fileHash);
    } finally {
      rmSync(archivePath, { force: true });
      await viewer.close();
    }
  });
  // A ready archive was made under the rules of its time. Fetching it later
  // must still respect the rules that hold now (task 16: lost access or a
  // required watermark cannot yield an unauthorized archive).
  const preparedRoom = async (browser: import("@playwright/test").Browser) => {
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Ready ZIP"),
    });
    const folders = await Promise.all(
      ["A", "B"].map((name) =>
        insertFolder({
          workspaceId,
          userId: ownerId,
          name,
          dataRoomId: room.id,
        }),
      ),
    );
    for (const folder of folders) {
      const { error } = await db()
        .from("documents")
        .insert({
          workspace_id: workspaceId,
          created_by: ownerId,
          data_room_id: room.id,
          folder_id: folder.id,
          title: `in-${folder.name}.pdf`,
          file_type: "pdf",
          size_bytes: pdfBytes.byteLength,
          storage_path: pdfPath,
          conversion_status: "completed",
        });
      if (error) throw new Error(error.message);
    }
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Ready ZIP link"),
      apply_watermark: false,
      can_download: true,
      email_verification: true,
    });
    const alice = uniqueEmail("zip-alice");
    for (const folder of folders) {
      await addFolderRule({
        workspaceId,
        linkId: link.id,
        folderId: folder.id,
        email: alice,
        ownerId,
      });
    }
    const viewer = await browser.newContext();
    await verifyPublicDataRoomEmail({
      request: viewer.request,
      linkId: link.id,
      dataRoomId: room.id,
      email: alice,
    });
    await enterRoom(viewer.request, link.id, room.id);
    const requested = await post(
      viewer.request,
      "/api/public/links/room-zip/request",
      { linkId: link.id, dataRoomId: room.id, scope: "room" },
    );
    expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(300);
    const jobId = (requested.body.job as { jobId: string }).jobId;
    expect((await runJobsUntilSettled(viewer.request, jobId)).status).toBe(
      "succeeded",
    );
    const fetchFile = () =>
      post(viewer.request, "/api/public/links/room-zip/file", {
        linkId: link.id,
        dataRoomId: room.id,
        jobId,
      });
    expect((await fetchFile()).status).toBe(200);
    return { room, link, folders, alice, viewer, jobId, fetchFile };
  };

  // A ready ZIP that no longer matches is refused with a clear answer (or
  // replaced by a fresh archive that matches); a server error is neither.
  const expectClearAnswer = (answer: Answer) => {
    expect(
      [200, 403, 404, 409, 410],
      `a clear answer, not ${answer.status} ${JSON.stringify(answer.body)}`,
    ).toContain(answer.status);
    if (answer.status !== 200) {
      expect(typeof answer.body.error, JSON.stringify(answer.body)).toBe(
        "string",
      );
    }
  };

  const archiveNames = async (url: string) => {
    const response = await fetch(url);
    return Object.keys(unzipSync(new Uint8Array(await response.arrayBuffer())))
      .filter((name) => !name.endsWith("/"))
      .sort();
  };

  test("a ready ZIP is not handed over with a folder the viewer has since lost (task 16)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const ready = await preparedRoom(browser);
    try {
      await db()
        .from("link_alc_allowed_folders_emails")
        .delete()
        .eq("link_id", ready.link.id)
        .eq("folder_id", ready.folders[1].id);
      const after = await ready.fetchFile();
      const names =
        after.status === 200 ? await archiveNames(String(after.body.url)) : [];
      console.log(
        `[fact] ready ZIP after folder B was removed: ${after.status} ${after.code ?? ""} ${JSON.stringify(names)}`,
      );
      expectClearAnswer(after);
      expect(
        names.filter((name) => name.includes("in-B")),
        "the archive handed over still holds folder B",
      ).toEqual([]);
    } finally {
      await ready.viewer.close();
    }
  });

  test("a ready ZIP is not handed over unmarked after the owner requires a watermark (task 16)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const ready = await preparedRoom(browser);
    try {
      const watermarkId = await insertWatermark(workspaceId);
      await db()
        .from("links")
        .update({ apply_watermark: true, watermark_id: watermarkId })
        .eq("id", ready.link.id);
      const after = await ready.fetchFile();
      console.log(
        `[fact] ready ZIP after a watermark became required: ${after.status} ${after.code ?? ""}`,
      );
      expectClearAnswer(after);
      expect(
        after.status,
        "the unmarked archive is handed over after a watermark became required",
      ).not.toBe(200);
    } finally {
      await ready.viewer.close();
    }
  });

  test("a ready ZIP belongs to the verified viewer, not only to the browser (task 16)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const ready = await preparedRoom(browser);
    try {
      // Bob may open only folder A, and verifies in the same browser.
      const bob = uniqueEmail("zip-bob");
      await addFolderRule({
        workspaceId,
        linkId: ready.link.id,
        folderId: ready.folders[0].id,
        email: bob,
        ownerId,
      });
      await verifyPublicDataRoomEmail({
        request: ready.viewer.request,
        linkId: ready.link.id,
        dataRoomId: ready.room.id,
        email: bob,
      });
      await enterRoom(ready.viewer.request, ready.link.id, ready.room.id);
      const after = await ready.fetchFile();
      const names =
        after.status === 200 ? await archiveNames(String(after.body.url)) : [];
      console.log(
        `[fact] Alice's ready ZIP fetched after Bob verified in the same browser: ${after.status} ${after.code ?? ""} ${JSON.stringify(names)}`,
      );
      expectClearAnswer(after);
      expect(
        names.filter((name) => name.includes("in-B")),
        "Bob receives Alice's archive with folder B",
      ).toEqual([]);
    } finally {
      await ready.viewer.close();
    }
  });
  test("a ready ZIP is not handed over once the link stops allowing downloads (task 16)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const ready = await preparedRoom(browser);
    try {
      await db()
        .from("links")
        .update({ can_download: false })
        .eq("id", ready.link.id);
      const after = await ready.fetchFile();
      console.log(
        `[fact] ready ZIP after downloads were turned off: ${after.status} ${after.code ?? ""}`,
      );
      expectClearAnswer(after);
      expect(
        after.status,
        "the archive is handed over without downloads",
      ).not.toBe(200);
    } finally {
      await ready.viewer.close();
    }
  });

  test("a ready ZIP is not handed over once the room is disabled (task 16)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    const ready = await preparedRoom(browser);
    try {
      await db()
        .from("data_rooms")
        .update({ is_disabled: true })
        .eq("id", ready.room.id);
      const after = await ready.fetchFile();
      console.log(
        `[fact] ready ZIP after the room was disabled: ${after.status} ${after.code ?? ""}`,
      );
      expectClearAnswer(after);
      expect(
        after.status,
        "the archive is handed over from a disabled room",
      ).not.toBe(200);
    } finally {
      await ready.viewer.close();
    }
  });

  // Round 3 (DK-70), findings c and d. A watermarked background ZIP draws
  // exactly the watermark it planned in step 1, and a ready ZIP is out of
  // date once its watermark template is edited in place. Each room has 101
  // PDFs (over the direct limit, as in the owner's reproduction), all
  // watermarked.
  const processorAuthorization = async (request: APIRequestContext) => {
    for (const secret of processorSecrets()) {
      const res = await request.post("/api/internal/jobs/process", {
        headers: { authorization: `Bearer ${secret}` },
        data: { wait: true, budgetMs: 0 },
      });
      if (res.status() === 200) return `Bearer ${secret}`;
    }
    throw new Error("no processor secret the server accepts");
  };

  type ZipJob = {
    status: string;
    steps: number;
    attempts: number;
    last_error_code: string | null;
  };
  const zipJob = async (jobId: string): Promise<ZipJob> =>
    (
      await db()
        .from("background_jobs" as never)
        .select("status, steps, attempts, last_error_code")
        .eq("id", jobId)
        .single()
    ).data as unknown as ZipJob;

  type ZipRecord = {
    run_id: string;
    status: string;
    storage_key: string | null;
    writer_state: Record<string, unknown> | null;
  };
  const zipRecord = async (jobId: string): Promise<ZipRecord> =>
    (
      await db()
        .from("room_zip_jobs" as never)
        .select("run_id, status, storage_key, writer_state")
        .eq("job_id", jobId)
        .single()
    ).data as unknown as ZipRecord;

  /** Runs every due job until a tick claims none (round 5 g isolation). */
  const drainDueJobs = async (request: APIRequestContext) => {
    const authorization = await processorAuthorization(request);
    await expect
      .poll(
        async () => {
          const res = await request.post("/api/internal/jobs/process", {
            headers: { authorization },
            data: { wait: true, budgetMs: 20_000 },
            timeout: 120_000,
          });
          return ((await res.json()) as { claimed?: number }).claimed ?? 0;
        },
        { timeout: 300_000, intervals: [250, 500, 1_000] },
      )
      .toBe(0);
  };

  const watermarkedRoom = async (
    browser: import("@playwright/test").Browser,
    options: {
      text: string;
      email: boolean;
      watermarkId?: string;
      apply?: boolean;
      /** No template: the watermark comes from the workspace branding. */
      branding?: boolean;
    },
  ) => {
    const watermarkId = options.branding
      ? ""
      : (options.watermarkId ??
        (await insertWatermark(workspaceId, { text: options.text })));
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: uniqueName("Watermarked ZIP"),
    });
    await insertDocumentRows({
      workspaceId,
      ownerId,
      dataRoomId: room.id,
      storagePath: pdfPath,
      count: DIRECT_MAX_FILES + 1,
      sizeBytes: () => pdfBytes.byteLength,
    });
    const link = await insertLink({
      workspace_id: workspaceId,
      data_room_id: room.id,
      created_by: ownerId,
      name: uniqueName("Watermarked ZIP link"),
      apply_watermark: options.apply ?? true,
      watermark_id: options.branding ? null : watermarkId,
      dynamic_watermark_email: options.email,
      dynamic_watermark_datetime: false,
      email_verification: true,
      can_download: true,
    });
    const email = uniqueEmail("zip-watermark");
    const viewer = await browser.newContext();
    await verifyPublicDataRoomEmail({
      request: viewer.request,
      linkId: link.id,
      dataRoomId: room.id,
      email,
    });
    await enterRoom(viewer.request, link.id, room.id);
    const requestZip = async (): Promise<string> => {
      const requested = await post(
        viewer.request,
        "/api/public/links/room-zip/request",
        { linkId: link.id, dataRoomId: room.id, scope: "room" },
      );
      expect(requested.status, JSON.stringify(requested.body)).toBeLessThan(
        300,
      );
      return (requested.body.job as { jobId: string }).jobId;
    };
    const fetchFile = (jobId: string) =>
      post(viewer.request, "/api/public/links/room-zip/file", {
        linkId: link.id,
        dataRoomId: room.id,
        jobId,
      });
    const setLink = async (
      patch: Database["public"]["Tables"]["links"]["Update"],
    ) => {
      const { error } = await db()
        .from("links")
        .update(patch)
        .eq("id", link.id);
      if (error) throw new Error(error.message);
    };
    return {
      watermarkId,
      room,
      link,
      email,
      viewer,
      requestZip,
      fetchFile,
      setLink,
    };
  };

  /** Runs the job's first step only: the list is made, no file is written. */
  const planOnly = async (request: APIRequestContext, jobId: string) => {
    const authorization = await processorAuthorization(request);
    await expect
      .poll(
        async () => {
          await request.post("/api/internal/jobs/process", {
            headers: { authorization },
            data: { wait: true, budgetMs: 1 },
          });
          return Boolean((await zipRecord(jobId)).writer_state);
        },
        { timeout: 60_000, intervals: [250, 500, 1_000] },
      )
      .toBe(true);
    const state = (await zipRecord(jobId)).writer_state as {
      central?: unknown[];
      pending?: unknown;
    };
    expect(
      [state.central?.length ?? 0, state.pending ?? null],
      "only the list is made; no file is written yet",
    ).toEqual([0, null]);
  };

  // Counts the PDFs in an archive whose page content draws each needle as a
  // text string (`(needle) Tj`). The watermark is a rotated grid clipped at
  // the page edges, so text extraction gives fragments; the drawing
  // operators hold every line whole.
  const WATERMARK_COUNT = `
import json, re, sys, zipfile, zlib
needles = json.loads(sys.argv[2])
counts = {n: 0 for n in needles}
files = 0
with zipfile.ZipFile(sys.argv[1]) as z:
    for info in z.infolist():
        if info.is_dir():
            continue
        files += 1
        data = z.read(info)
        content = b""
        for m in re.finditer(rb"stream\\r?\\n(.*?)endstream", data, re.S):
            try:
                content += zlib.decompressobj().decompress(m.group(1))
            except zlib.error:
                content += m.group(1)
        for n in needles:
            if ("(" + n + ") Tj").encode() in content:
                counts[n] += 1
print(json.dumps({"files": files, "counts": counts}))
`;

  const archiveWatermarks = async (
    url: string,
    archivePath: string,
    needles: string[],
  ): Promise<{ files: number; counts: Record<string, number> }> => {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    await pipeline(
      Readable.fromWeb(response.body as unknown as WebReadableStream),
      createWriteStream(archivePath),
    );
    return JSON.parse(
      execFileSync(
        "python3",
        ["-I", "-c", WATERMARK_COUNT, archivePath, JSON.stringify(needles)],
        { encoding: "utf8", maxBuffer: 1024 * 1024 },
      ),
    ) as { files: number; counts: Record<string, number> };
  };

  test("a ZIP whose email watermark line is turned off while it is written gives no archive (round 3 c)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    // The owner's reproduction (DK-70 round 3, finding c): the ZIP was
    // planned with the email line on, the line was turned off for the
    // file-writing step and back on before download. On 5eee59c the archive
    // was handed over and all 101 PDFs lacked the email line. A ZIP must
    // draw exactly the watermark it planned, or give no archive.
    const STATIC = "ROUND3 C STATIC";
    const room = await watermarkedRoom(browser, { text: STATIC, email: true });
    const archivePath = testInfo.outputPath("round3-c.zip");
    try {
      const jobId = await room.requestZip();
      await planOnly(room.viewer.request, jobId);
      await room.setLink({ dynamic_watermark_email: false });
      const run = await runJobsUntilSettled(
        room.viewer.request,
        jobId,
        300_000,
      );
      await room.setLink({ dynamic_watermark_email: true });
      const job = await zipJob(jobId);
      const record = await zipRecord(jobId);
      const file = await room.fetchFile(jobId);
      console.log(
        `[fact] round 3 c, email line off while writing: job ${job.status} (${job.last_error_code}), record ${record.status}, archive ${record.storage_key ? "kept" : "none"}; file route ${file.status} ${file.code ?? ""}`,
      );
      expect(run.status).toBe("dead");
      expect(job.last_error_code).toBe("watermark_failed");
      expect(record.status).toBe("failed");
      expect(record.storage_key, "no archive is kept").toBeNull();
      expect(file.status, "no archive is handed over").not.toBe(200);
      expectClearAnswer(file);

      // Control: asked again with the line on, the ZIP is built again (the
      // same job, a new run) and every PDF carries the line.
      expect(await room.requestZip()).toBe(jobId);
      expect((await zipRecord(jobId)).run_id, "a new run").not.toBe(
        record.run_id,
      );
      expect(
        (await runJobsUntilSettled(room.viewer.request, jobId, 300_000)).status,
      ).toBe("succeeded");
      const ready = await room.fetchFile(jobId);
      expect(ready.status, JSON.stringify(ready.body)).toBe(200);
      const marks = await archiveWatermarks(
        String(ready.body.url),
        archivePath,
        [STATIC, room.email],
      );
      const withStatic = marks.counts[STATIC];
      const withEmail = marks.counts[room.email];
      console.log(
        `[fact] round 3 c control: ${marks.files} PDFs, ${withStatic} with the static line, ${withEmail} with the email line`,
      );
      expect([marks.files, withStatic, withEmail]).toEqual([
        DIRECT_MAX_FILES + 1,
        DIRECT_MAX_FILES + 1,
        DIRECT_MAX_FILES + 1,
      ]);
    } finally {
      rmSync(archivePath, { force: true });
      await room.viewer.close();
    }
  });

  test("a template edit on the same id makes the ready ZIP out of date; asking again builds one with the new text (round 3 d)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    // The owner's reproduction (DK-70 round 3, finding d): the template's
    // text was changed in place after the ZIP was ready. On 5eee59c the
    // viewer downloaded a byte-identical archive with the old text on all
    // 101 PDFs, without waiting for the 24-hour expiry.
    const OLD = "ROUND3 D OLD TEXT";
    const NEW = "ROUND3 D NEW TEXT";
    const room = await watermarkedRoom(browser, { text: OLD, email: false });
    const archivePath = testInfo.outputPath("round3-d.zip");
    try {
      const jobId = await room.requestZip();
      expect(
        (await runJobsUntilSettled(room.viewer.request, jobId, 300_000)).status,
      ).toBe("succeeded");
      const firstRun = (await zipRecord(jobId)).run_id;
      const before = await room.fetchFile(jobId);
      expect(before.status, JSON.stringify(before.body)).toBe(200);
      const oldMarks = await archiveWatermarks(
        String(before.body.url),
        archivePath,
        [OLD],
      );
      expect(oldMarks.counts[OLD], "the first ZIP has the old text").toBe(
        DIRECT_MAX_FILES + 1,
      );

      const { data: template, error: readError } = await db()
        .from("watermarks")
        .select("definition")
        .eq("id", room.watermarkId)
        .single();
      if (readError) throw new Error(readError.message);
      const { error: editError } = await db()
        .from("watermarks")
        .update({
          definition: {
            ...(template.definition as Record<string, unknown>),
            text: NEW,
          },
        })
        .eq("id", room.watermarkId);
      if (editError) throw new Error(editError.message);

      const after = await room.fetchFile(jobId);
      // Asking again builds the ZIP again: the same job, a new run.
      expect(await room.requestZip()).toBe(jobId);
      const secondRun = (await zipRecord(jobId)).run_id;
      console.log(
        `[fact] round 3 d, template edited in place: ready ZIP ${after.status} ${after.code ?? ""}; asking again gives ${secondRun === firstRun ? "the same archive" : "a new build"}`,
      );
      expect([after.status, after.code]).toEqual([409, "ROOM_ZIP_OUT_OF_DATE"]);
      expect(secondRun, "the old archive is not reused").not.toBe(firstRun);
      expect(
        (await runJobsUntilSettled(room.viewer.request, jobId, 300_000)).status,
      ).toBe("succeeded");
      const ready = await room.fetchFile(jobId);
      expect(ready.status, JSON.stringify(ready.body)).toBe(200);
      const newMarks = await archiveWatermarks(
        String(ready.body.url),
        archivePath,
        [NEW, OLD],
      );
      console.log(
        `[fact] round 3 d, new ZIP: ${newMarks.files} PDFs, ${newMarks.counts[NEW]} with the new text, ${newMarks.counts[OLD]} with the old text`,
      );
      expect([
        newMarks.files,
        newMarks.counts[NEW],
        newMarks.counts[OLD],
      ]).toEqual([DIRECT_MAX_FILES + 1, DIRECT_MAX_FILES + 1, 0]);
    } finally {
      rmSync(archivePath, { force: true });
      await room.viewer.close();
    }
  });

  test("a watermark template that cannot be read fails closed: no archive while writing, out of date on a ready ZIP (round 3 c and d)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    const room = await watermarkedRoom(browser, {
      text: "ROUND3 READ FAULT",
      email: true,
    });
    try {
      // A build: one failed template read in a writing step fails the job.
      const buildId = await room.requestZip();
      await planOnly(room.viewer.request, buildId);
      const authorization = await processorAuthorization(room.viewer.request);
      // Tick until the job takes its first writing step while the fault is
      // armed (a tick can find the job not yet claimable and claim nothing).
      const plannedSteps = (await zipJob(buildId)).steps;
      const faultedStep = await withOneFailedRead("/watermarks", () =>
        expect
          .poll(
            async () => {
              await room.viewer.request.post("/api/internal/jobs/process", {
                headers: { authorization },
                data: { wait: true, budgetMs: 1 },
              });
              const job = await zipJob(buildId);
              return (
                job.steps > plannedSteps ||
                !/^(queued|running)$/.test(job.status)
              );
            },
            { timeout: 60_000, intervals: [250, 500, 1_000] },
          )
          .toBe(true),
      );
      const run = await runJobsUntilSettled(
        room.viewer.request,
        buildId,
        300_000,
      );

      const job = await zipJob(buildId);
      const record = await zipRecord(buildId);

      // A ready ZIP: one failed template read on the file route refuses it
      // as out of date; the next request, with the read working, hands it
      // over.
      const failedRun = record.run_id;
      const readyId = await room.requestZip();
      expect(readyId).toBe(buildId);
      expect((await zipRecord(readyId)).run_id, "a new run").not.toBe(
        failedRun,
      );
      expect(
        (await runJobsUntilSettled(room.viewer.request, readyId, 300_000))
          .status,
      ).toBe("succeeded");
      const faultedFile = await withOneFailedRead("/watermarks", () =>
        room.fetchFile(readyId),
      );
      const nextFile = await room.fetchFile(readyId);
      console.log(
        `[fact] round 3, failed template read: ready ZIP ${faultedFile.result.status} ${faultedFile.result.code ?? ""} (fault used: ${faultedFile.fired}), then ${nextFile.status}; build: job ${job.status} (${job.last_error_code}) (fault used: ${faultedStep.fired}), record ${record.status}, archive ${record.storage_key ? "kept" : "none"}`,
      );
      expect(faultedFile.fired).toBe(true);
      expect([faultedFile.result.status, faultedFile.result.code]).toEqual([
        409,
        "ROOM_ZIP_OUT_OF_DATE",
      ]);
      expect(nextFile.status).toBe(200);
      expect(faultedStep.fired).toBe(true);
      expect(run.status).toBe("dead");
      expect(job.last_error_code).toBe("watermark_failed");
      expect(record.storage_key, "no archive is kept").toBeNull();
    } finally {
      await room.viewer.close();
    }
  });

  test("workspace branding that cannot be read: the request and file routes answer 503 and delete nothing; the job step retries and the ZIP completes (round 5 g)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    // Owner's round 5 decision (g). The link requires a watermark and has no
    // template, so the mark comes from the workspace branding. On fe43d0c a
    // failed branding read was taken for "no branding": the digest changed,
    // so a ready ZIP could be handed out or rebuilt on the default mark. Now
    // the request and file routes answer 503 and hand out or delete
    // nothing, and a job step retries until the read works.
    const TEXT = `ROUND5 G ${randomUUID().slice(0, 6).toUpperCase()}`;
    const { error: brandingError } = await db().from("branding").upsert(
      {
        workspace_id: workspaceId,
        company_name: "Round 5 g",
        watermark_title: TEXT,
        watermark_color: "#4B5563",
        watermark_font_size: 1.2,
        watermark_opacity: 0.65,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "workspace_id" },
    );
    if (brandingError) throw new Error(brandingError.message);
    const room = await watermarkedRoom(browser, {
      text: TEXT,
      email: false,
      branding: true,
    });
    const archivePath = testInfo.outputPath("round5-g.zip");
    // Other due jobs first, so the one failed read is this job's.
    await drainDueJobs(room.viewer.request);
    const records = async () =>
      ((
        await db()
          .from("room_zip_jobs" as never)
          .select("job_id, status, storage_key, run_id")
          .eq("data_room_id", room.room.id)
      ).data as unknown as {
        job_id: string;
        status: string;
        storage_key: string | null;
        run_id: string;
      }[]) ?? [];
    const request = () =>
      post(room.viewer.request, "/api/public/links/room-zip/request", {
        linkId: room.link.id,
        dataRoomId: room.room.id,
        scope: "room",
      });
    try {
      // 1. The request route, branding read fails: 503, no ZIP is made.
      const refused = await withOneFailedRead("/branding", request);
      const afterRefusal = await records();
      console.log(
        `[fact] (g) request route, branding read failed (fault used: ${refused.fired}): ${refused.result.status} ${JSON.stringify(refused.result.body)}; ZIP records ${afterRefusal.length}`,
      );
      expect(refused.fired).toBe(true);
      expect(refused.result.status).toBe(503);
      expect(refused.result.body.error).toBe(
        "The watermark settings couldn't load. Try again.",
      );
      expect(afterRefusal, "no ZIP is made").toEqual([]);

      // 2. A job step, branding read fails: the job retries, not dead.
      const jobId = await room.requestZip();
      await planOnly(room.viewer.request, jobId);
      const authorization = await processorAuthorization(room.viewer.request);
      const plannedSteps = (await zipJob(jobId)).steps;
      const faultedStep = await withOneFailedRead("/branding", () =>
        expect
          .poll(
            async () => {
              await room.viewer.request.post("/api/internal/jobs/process", {
                headers: { authorization },
                data: { wait: true, budgetMs: 1 },
              });
              const job = await zipJob(jobId);
              return (
                job.attempts > 1 ||
                job.steps > plannedSteps ||
                !/^(queued|running)$/.test(job.status)
              );
            },
            { timeout: 60_000, intervals: [250, 500, 1_000] },
          )
          .toBe(true),
      );
      const retrying = await zipJob(jobId);
      const retryingRecord = await zipRecord(jobId);
      console.log(
        `[fact] (g) job step, branding read failed (fault used: ${faultedStep.fired}): job ${retrying.status} (${retrying.last_error_code}), attempts ${retrying.attempts}; record ${retryingRecord.status}, archive ${retryingRecord.storage_key ? "kept" : "none"}`,
      );
      expect(faultedStep.fired).toBe(true);
      expect(retrying.status, "the step waits to retry").toBe("failed");
      expect(retrying.last_error_code).toBe("storage_unavailable");
      expect(retryingRecord.status).not.toBe("failed");

      // The read works again: the job completes with the branding mark.
      await expect
        .poll(
          async () => {
            const job = await zipJob(jobId);
            if (job.status === "failed") {
              await db().rpc(
                "run_background_job_now" as never,
                { p_job_id: jobId } as never,
              );
            }
            await room.viewer.request.post("/api/internal/jobs/process", {
              headers: { authorization },
              data: { wait: true, budgetMs: 20_000 },
            });
            return (await zipJob(jobId)).status;
          },
          { timeout: 300_000, intervals: [500, 1_000, 2_000] },
        )
        .toBe("succeeded");
      const ready = await zipRecord(jobId);
      expect(ready.status).toBe("ready");
      expect(ready.storage_key).toEqual(expect.any(String));

      // 3. The file route on the ready ZIP, branding read fails: 503, the
      // archive is kept and handed over on the next request.
      const faultedFile = await withOneFailedRead("/branding", () =>
        room.fetchFile(jobId),
      );
      const keptRecord = await zipRecord(jobId);
      const nextFile = await room.fetchFile(jobId);
      console.log(
        `[fact] (g) file route, branding read failed (fault used: ${faultedFile.fired}): ${faultedFile.result.status} ${JSON.stringify(faultedFile.result.body)}; record ${keptRecord.status}, same archive ${keptRecord.storage_key === ready.storage_key}; next request ${nextFile.status}`,
      );
      expect(faultedFile.fired).toBe(true);
      expect(faultedFile.result.status).toBe(503);
      expect(faultedFile.result.body.url, "no archive").toBeUndefined();
      expect(keptRecord.status, "nothing deleted").toBe("ready");
      expect(keptRecord.storage_key).toBe(ready.storage_key);
      expect(keptRecord.run_id).toBe(ready.run_id);
      expect(nextFile.status, JSON.stringify(nextFile.body)).toBe(200);
      const marks = await archiveWatermarks(
        String(nextFile.body.url),
        archivePath,
        [TEXT],
      );
      console.log(
        `[fact] (g) archive after recovery: ${marks.files} PDFs, ${marks.counts[TEXT]} with the branding mark`,
      );
      expect([marks.files, marks.counts[TEXT]]).toEqual([
        DIRECT_MAX_FILES + 1,
        DIRECT_MAX_FILES + 1,
      ]);
      // Asking again for the ready ZIP returns the same job and archive.
      const again = await request();
      expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
      expect((again.body.job as { jobId: string }).jobId).toBe(jobId);
      expect((await zipRecord(jobId)).storage_key).toBe(ready.storage_key);

      // 4. What the viewer sees on the 503, and whether asking again works.
      const page = await room.viewer.newPage();
      await page.goto(`/r/${room.room.id}/${room.link.id}`);
      const panel = page.getByRole("region").filter({
        has: page.getByText("Your ZIP is ready"),
      });
      await expect(panel).toBeVisible({ timeout: 30_000 });
      const download = panel.getByRole("button", { name: "Download ZIP" });
      const uiFile = await withOneFailedRead("/branding", async () => {
        const answer = page.waitForResponse((res) =>
          res.url().includes("/api/public/links/room-zip/file"),
        );
        await download.click();
        const status = (await answer).status();
        await expect(
          panel.getByText(
            "Unable to download ZIP right now. Please try again.",
          ),
        ).toBeVisible();
        return status;
      });
      await page.screenshot({
        path: testInfo.outputPath("round5-g-download-503.png"),
      });
      const downloadStarted = page.waitForEvent("download");
      await download.click();
      const downloaded = await downloadStarted;
      console.log(
        `[fact] (g) viewer, Download ZIP while the branding read fails: file route ${uiFile.result} (fault used: ${uiFile.fired}), panel says "Unable to download ZIP right now. Please try again." and keeps the Download ZIP button; clicking it again downloads ${downloaded.suggestedFilename()}`,
      );
      expect(uiFile.fired).toBe(true);
      expect(uiFile.result).toBe(503);
      await downloaded.cancel();
    } finally {
      rmSync(archivePath, { force: true });
      await db().from("branding").delete().eq("workspace_id", workspaceId);
      await room.viewer.close();
    }
  });

  test("the room page when the branding read fails on Prepare ZIP: an error with Try again, which then starts the ZIP (round 5 g)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(300_000);
    const TEXT = `ROUND5 G UI ${randomUUID().slice(0, 6).toUpperCase()}`;
    const { error: brandingError } = await db().from("branding").upsert(
      {
        workspace_id: workspaceId,
        company_name: "Round 5 g",
        watermark_title: TEXT,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "workspace_id" },
    );
    if (brandingError) throw new Error(brandingError.message);
    const room = await watermarkedRoom(browser, {
      text: TEXT,
      email: false,
      branding: true,
    });
    try {
      const page = await room.viewer.newPage();
      await page.goto(`/r/${room.room.id}/${room.link.id}`);
      await page.getByRole("button", { name: "Download", exact: true }).click();
      await page
        .getByRole("menuitem", { name: "Download entire data room (.zip)" })
        .click();
      const panel = page.getByRole("region").filter({
        has: page.getByText("Large download"),
      });
      const prepare = panel.getByRole("button", { name: "Prepare ZIP" });
      await expect(prepare).toBeVisible({ timeout: 30_000 });
      const refused = await withOneFailedRead("/branding", async () => {
        const answer = page.waitForResponse((res) =>
          res.url().includes("/api/public/links/room-zip/request"),
        );
        await prepare.click();
        const status = (await answer).status();
        await expect(
          page.getByText(
            "We couldn’t start preparing the ZIP. Please try again.",
          ),
        ).toBeVisible();
        return status;
      });
      await page.screenshot({
        path: testInfo.outputPath("round5-g-prepare-503.png"),
      });
      const failedPanel = page.getByRole("region").filter({
        has: page.getByText("The ZIP couldn’t be prepared"),
      });
      await failedPanel.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByText("Preparing your ZIP")).toBeVisible({
        timeout: 30_000,
      });
      const made = (
        (
          await db()
            .from("room_zip_jobs" as never)
            .select("job_id")
            .eq("data_room_id", room.room.id)
        ).data as unknown as { job_id: string }[]
      ).length;
      console.log(
        `[fact] (g) viewer, Prepare ZIP while the branding read fails: request route ${refused.result} (fault used: ${refused.fired}); the panel says "The ZIP couldn’t be prepared. We couldn’t start preparing the ZIP. Please try again." with a Try again button; Try again then shows "Preparing your ZIP" (${made} ZIP record)`,
      );
      expect(refused.fired).toBe(true);
      expect(refused.result).toBe(503);
      expect(made).toBe(1);
      // Finish the ZIP the test started, so no later test's tick takes it.
      const { job_id: madeJob } = (
        (
          await db()
            .from("room_zip_jobs" as never)
            .select("job_id")
            .eq("data_room_id", room.room.id)
        ).data as unknown as { job_id: string }[]
      )[0];
      expect(
        (await runJobsUntilSettled(room.viewer.request, madeJob, 300_000))
          .status,
      ).toBe("succeeded");
    } finally {
      await db().from("branding").delete().eq("workspace_id", workspaceId);
      await room.viewer.close();
    }
  });

  test("a watermarked build saved before the planned-watermark check gives no archive (round 3 c)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    // A build in progress when round 3 ships has a writer state without the
    // planned watermark's digest (`wm`). It cannot prove its watermark, so
    // its first watermarked file fails the job.
    const room = await watermarkedRoom(browser, {
      text: "ROUND3 OLD STATE",
      email: false,
    });
    try {
      const jobId = await room.requestZip();
      await planOnly(room.viewer.request, jobId);
      const { wm: _wm, ...olderState } = (await zipRecord(jobId))
        .writer_state as Record<string, unknown>;
      expect(_wm, "the new state holds the planned digest").toEqual(
        expect.any(String),
      );
      const { error } = await db()
        .from("room_zip_jobs" as never)
        .update({ writer_state: olderState } as never)
        .eq("job_id", jobId);
      if (error) throw new Error(error.message);
      const run = await runJobsUntilSettled(
        room.viewer.request,
        jobId,
        300_000,
      );
      const job = await zipJob(jobId);
      const record = await zipRecord(jobId);
      const file = await room.fetchFile(jobId);
      console.log(
        `[fact] round 3, build saved without the digest: job ${job.status} (${job.last_error_code}), record ${record.status}, archive ${record.storage_key ? "kept" : "none"}, file route ${file.status} ${file.code ?? ""}`,
      );
      expect(run.status).toBe("dead");
      expect(job.last_error_code).toBe("watermark_failed");
      expect(record.storage_key, "no archive is kept").toBeNull();
      expect(file.status).not.toBe(200);
    } finally {
      await room.viewer.close();
    }
  });

  test("a watermark image that cannot be read fails closed: no archive while writing, out of date on a ready ZIP (round 3 c and d)", async ({
    browser,
  }, testInfo) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    // A hybrid template (text and image). Its image is read from storage in
    // every writing step and on the file route; a read that fails must not
    // give a ZIP, or hand one over, drawn without the image.
    const image = {
      logicalBucket: BRANDING_ASSETS_BUCKET_NAME,
      path: `${workspaceId}/watermarks/${randomUUID()}.png`,
    } as const;
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    );
    await putTestObject(image, png);
    const { data: template, error } = await db()
      .from("watermarks")
      .insert({
        workspace_id: workspaceId,
        name: uniqueName("Hybrid watermark"),
        definition: {
          type: "hybrid",
          text: "ROUND3 IMAGE",
          pattern: "grid",
          fontSize: 1.6,
          opacity: 0.35,
          color: "#4B5563",
          rotationDeg: 0,
          xSpacing: 320,
          ySpacing: 320,
          imageWidthPt: 48,
          imageHeightPt: 48,
        },
        image_storage_path: image.path,
        is_default: false,
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    const room = await watermarkedRoom(browser, {
      text: "ROUND3 IMAGE",
      email: false,
      watermarkId: template.id,
    });
    const archivePath = testInfo.outputPath("round3-image.zip");
    try {
      // A build: the image is gone after the list was made.
      const jobId = await room.requestZip();
      await planOnly(room.viewer.request, jobId);
      await deleteTestObject(image);
      const run = await runJobsUntilSettled(
        room.viewer.request,
        jobId,
        300_000,
      );
      const job = await zipJob(jobId);
      const record = await zipRecord(jobId);

      // A ready ZIP: made with the image, then the image is gone.
      await putTestObject(image, png);
      expect(await room.requestZip()).toBe(jobId);
      expect(
        (await runJobsUntilSettled(room.viewer.request, jobId, 300_000)).status,
      ).toBe("succeeded");
      const ready = await room.fetchFile(jobId);
      expect(ready.status, JSON.stringify(ready.body)).toBe(200);
      const marks = await archiveWatermarks(
        String(ready.body.url),
        archivePath,
        ["ROUND3 IMAGE"],
      );
      await deleteTestObject(image);
      const after = await room.fetchFile(jobId);

      // Asked again while the image is still gone (fact only).
      expect(await room.requestZip()).toBe(jobId);
      const missing = await runJobsUntilSettled(
        room.viewer.request,
        jobId,
        300_000,
      );
      const missingJob = await zipJob(jobId);
      console.log(
        `[fact] round 3, watermark image read fails: build job ${job.status} (${job.last_error_code}), archive ${record.storage_key ? "kept" : "none"}; ready ZIP made with the image: ${marks.files} PDFs, ${marks.counts["ROUND3 IMAGE"]} with the text; after the image is gone: file route ${after.status} ${after.code ?? ""}; asked again with the image gone: job ${missing.status} (${missingJob.last_error_code ?? "no error"})`,
      );
      expect(run.status).toBe("dead");
      expect(job.last_error_code).toBe("watermark_failed");
      expect(record.storage_key, "no archive is kept").toBeNull();
      expect(marks.counts["ROUND3 IMAGE"]).toBe(DIRECT_MAX_FILES + 1);
      expect([after.status, after.code]).toEqual([409, "ROOM_ZIP_OUT_OF_DATE"]);
    } finally {
      rmSync(archivePath, { force: true });
      await room.viewer.close();
    }
  });

  test("a ready ZIP stored with a round 2 (v: 1) fingerprint is out of date and built again (round 3 d)", async ({
    browser,
  }) => {
    test.skip(
      BACKGROUND_JOBS_OFF,
      "BACKGROUND_JOBS=off makes no background ZIP",
    );
    test.setTimeout(600_000);
    // A ZIP made ready before round 3 carries a fingerprint of version 1. The
    // test rebuilds the server's fingerprint (an HMAC with the cookie secret
    // over the scope, the folder, the required watermark and the files),
    // checks its version 2 against what the server stored, then stores the
    // version 1 value the old code wrote for the same archive.
    const cookieSecret =
      process.env.COOKIE_SECRET ??
      readFileSync(".env.local", "utf8").match(
        /^COOKIE_SECRET=["']?([^"'\n]+)/m,
      )?.[1];
    expect(cookieSecret, "the server's cookie secret").toBeTruthy();
    const room = await watermarkedRoom(browser, {
      text: "unused",
      email: false,
      apply: false,
    });
    try {
      const jobId = await room.requestZip();
      expect(
        (await runJobsUntilSettled(room.viewer.request, jobId, 300_000)).status,
      ).toBe("succeeded");
      const { data: documents } = await db()
        .from("documents")
        .select("id, storage_path")
        .eq("data_room_id", room.room.id);
      const files = (documents ?? [])
        .map((doc) => `${doc.id}|raw|${doc.storage_path}`)
        .sort();
      const fingerprint = (v: number) =>
        createHmac("sha256", cookieSecret!)
          .update(
            JSON.stringify({
              v,
              scope: "room",
              folderId: null,
              watermark: null,
              files,
            }),
          )
          .digest("base64url");
      const { data: stored } = await db()
        .from("room_zip_jobs" as never)
        .select("access_fingerprint, run_id")
        .eq("job_id", jobId)
        .single();
      const record = stored as unknown as {
        access_fingerprint: string;
        run_id: string;
      };
      expect(
        record.access_fingerprint,
        "the rebuilt version 2 matches the server",
      ).toBe(fingerprint(2));
      const { error } = await db()
        .from("room_zip_jobs" as never)
        .update({ access_fingerprint: fingerprint(1) } as never)
        .eq("job_id", jobId);
      if (error) throw new Error(error.message);

      const file = await room.fetchFile(jobId);
      expect(await room.requestZip()).toBe(jobId);
      const rebuilt = await zipRecord(jobId);
      console.log(
        `[fact] round 3, ready ZIP with a v1 fingerprint: file route ${file.status} ${file.code ?? ""}; asking again gives ${rebuilt.run_id === record.run_id ? "the same archive" : "a new build"}`,
      );
      expect([file.status, file.code]).toEqual([409, "ROOM_ZIP_OUT_OF_DATE"]);
      expect(rebuilt.run_id, "a new build").not.toBe(record.run_id);
      expect(
        (await runJobsUntilSettled(room.viewer.request, jobId, 300_000)).status,
      ).toBe("succeeded");
      expect((await room.fetchFile(jobId)).status).toBe(200);
    } finally {
      await room.viewer.close();
    }
  });
});
