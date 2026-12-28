import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";

// Picture files (PNG, JPG, WebP) as pages: drawn by the real process, the way
// up the camera held them, on white, and refused before anything is decoded
// when they are too large or stop too early.

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  SUPABASE_SERVICE_ROLE_KEY: "dummy",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
});
const nodeRequire = createRequire(import.meta.url);
const serverOnlyPath = nodeRequire.resolve("server-only");
nodeRequire.cache[serverOnlyPath] = {
  id: serverOnlyPath,
  filename: serverOnlyPath,
  loaded: true,
  exports: {},
} as unknown as NodeJS.Module;

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const DOCUMENT = "33333333-3333-4333-8333-333333333333";
const CALLER = {
  workspaceId: WORKSPACE,
  userId: USER,
  actor: { type: "member" as const, userId: USER },
};

/** 80 x 40: red on the left, green on the right, or nothing at all. */
const picture = async (empty = false) => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(80, 40);
  const context = canvas.getContext("2d");
  if (!empty) {
    context.fillStyle = "#ff0000";
    context.fillRect(0, 0, 40, 40);
    context.fillStyle = "#00ff00";
    context.fillRect(40, 0, 40, 40);
  }
  return canvas;
};

/** The JPEG with a note that the camera was turned by 90 degrees. */
const withRotation = (jpeg: Buffer, orientation: number): Buffer => {
  const tiff = Buffer.alloc(26);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, body.length + 2]);
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
};

/** A black PNG of this size, or one that only says it is so large. */
const largePng = (width: number, height: number, full = false): Buffer => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      deflateSync(Buffer.alloc(full ? (width + 1) * height : 8), { level: 1 }),
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

const draw = async (
  file: Uint8Array,
  fileType: string,
  pageIndex = 0,
  download: { ok: boolean; status?: number } = { ok: true },
) => {
  const { getPagePicture } =
    await import("@/modules/documents/server/pagePicture");
  type Deps = NonNullable<Parameters<typeof getPagePicture>[4]>;
  const query = {
    select: () => query,
    eq: () => query,
    contains: () => query,
    limit: async () => ({ data: [], error: null }),
    maybeSingle: async () => ({
      data: {
        id: DOCUMENT,
        workspace_id: WORKSPACE,
        data_room_id: null,
        file_type: fileType,
        storage_path: `workspaces/a.${fileType}`,
        converted_storage_path: null,
        conversion_status: "completed",
      },
      error: null,
    }),
  };
  return getPagePicture(CALLER, DOCUMENT, pageIndex, {}, {
    createServiceClient: () => ({ from: () => query }),
    hasPermission: async () => true,
    downloadBounded: async () =>
      download.ok ? { ok: true, buffer: Buffer.from(file) } : download,
    provider: { capabilities: new Set() },
  } as unknown as Deps);
};

/** Size, and the colour in the middle of each quarter. */
const look = async (answer: Awaited<ReturnType<typeof draw>>) => {
  assert.ok(
    answer.ok && answer.picture.status === "ok",
    JSON.stringify(answer),
  );
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(Buffer.from(answer.picture.bytes));
  const context = createCanvas(image.width, image.height).getContext("2d");
  context.drawImage(image, 0, 0);
  const at = (x: number, y: number) => {
    const [r, g, b] = context.getImageData(
      Math.floor(image.width * x),
      Math.floor(image.height * y),
      1,
      1,
    ).data;
    if (r > 230 && g > 230 && b > 230) return "white";
    if (r > 200 && g < 60) return "red";
    if (g > 200 && r < 60) return "green";
    return `${r},${g},${b}`;
  };
  return {
    size: [image.width, image.height],
    colours: [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)],
  };
};

test("PNG, JPG and WebP are drawn whole, and light comes through as white", async () => {
  const canvas = await picture();
  const upright = {
    size: [80, 40],
    colours: ["red", "green", "red", "green"],
  };
  const files = {
    png: canvas.toBuffer("image/png"),
    jpg: canvas.toBuffer("image/jpeg", 95),
    webp: canvas.toBuffer("image/webp", 95),
  };
  for (const [fileType, file] of Object.entries(files)) {
    assert.deepEqual(await look(await draw(file, fileType)), upright, fileType);
  }
  // The bytes decide what it is, not the name.
  assert.deepEqual(await look(await draw(files.webp, "png")), upright);
  const clear = (await picture(true)).toBuffer("image/png");
  assert.deepEqual((await look(await draw(clear, "png"))).colours, [
    "white",
    "white",
    "white",
    "white",
  ]);
});

test("a photo is drawn the way up the camera held it", async () => {
  const jpeg = (await picture()).toBuffer("image/jpeg", 95);
  // 6: turned clockwise by 90 degrees, so the left side is on top.
  assert.deepEqual(await look(await draw(withRotation(jpeg, 6), "jpg")), {
    size: [40, 80],
    colours: ["red", "red", "green", "green"],
  });
});

test("the size is checked before the picture is unpacked", async () => {
  const refused = async (file: Uint8Array) => {
    const answer = await draw(file, "png");
    assert.ok(answer.ok);
    return answer.picture.status === "refused"
      ? answer.picture.reason
      : answer.picture.status;
  };
  // 50 million pixels are the most.
  assert.equal(await refused(largePng(10_000, 5_001)), "too_complex");
  assert.equal(await refused(largePng(60_000, 60_000)), "too_complex");
  assert.equal(await refused(largePng(10_000, 5_000, true)), "ok");
});

test("a file that stops early is damaged, and another kind is not supported", async () => {
  const canvas = await picture();
  const status = async (file: Uint8Array, fileType: string) => {
    const answer = await draw(file, fileType);
    return answer.ok && answer.picture.status === "refused"
      ? answer.picture.reason
      : answer;
  };
  for (const [fileType, file] of Object.entries({
    png: canvas.toBuffer("image/png"),
    jpg: canvas.toBuffer("image/jpeg", 95),
    webp: canvas.toBuffer("image/webp", 95),
  })) {
    const half = file.subarray(0, Math.floor(file.length * 0.6));
    assert.equal(await status(half, fileType), "damaged", fileType);
  }
  assert.equal(await status(new Uint8Array(0), "png"), "damaged");
  assert.equal(
    await status(Buffer.from("GIF89a no picture"), "png"),
    "unsupported",
  );
});

test("a picture file has one page, and a missing file says so", async () => {
  const file = (await picture()).toBuffer("image/png");
  const second = await draw(file, "png", 1);
  assert.equal(!second.ok && second.code, "PAGE_NOT_FOUND");
  const missing = await draw(file, "png", 0, { ok: false, status: 404 });
  assert.equal(!missing.ok && missing.code, "FILE_MISSING");
  assert.equal(!missing.ok && missing.status, 410);
});
