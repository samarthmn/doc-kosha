import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
  DATA_ROOM_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import type { Database } from "../../src/types/generated/supabase";
import { addFolderRule, verifyPublicDataRoomEmail } from "./helpers/bigRoom";
import {
  getAuthUserIdByEmail,
  insertDataRoom,
  insertFolder,
  insertLink,
  insertWatermark,
} from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";
import { uniqueEmail, uniqueName } from "./helpers/random";
import { putTestObject } from "./helpers/storage";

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
});
