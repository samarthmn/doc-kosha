// Draws one page of a PDF, or a picture file, as a JPEG. drawPage.ts runs this
// file as its own Node process, one process for each page, because PDF.js can
// loop for ever or use gigabytes on a hostile file. It is never bundled or
// imported.
//
//   stdin   the PDF or the picture
//   argv[2] what it is, the page and the limits, as JSON (see `DrawLimits`)
//   stdout  the JPEG, and nothing else
//   exit    0, or one of REFUSED below; any other end is not a refusal
//
// Nothing is written to disk, fetched from a network or logged: the messages
// of PDF.js can quote the document.
import console from "node:console";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { setInterval, setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";

import { readPictureHeader } from "./picture-header.mjs";

/** Exit codes, read by drawPage.ts. */
const REFUSED = { damaged: 10, too_complex: 11, unsupported: 12 };

const JPEG_QUALITIES = [85, 70];
const SMALLER_STEP = 0.8;
const MEMORY_CHECK_MS = 25;

// PDF.js draws what it can and only warns about the rest, so a page can come
// out white, or without the box that covers something. These warnings (PDF.js
// 5.4.296, the pinned version) mean that a part of the page is missing.
const MISSING_PART_WARNINGS = [
  ["Image exceeded maximum allowed size", "too_complex"],
  ["Image dimensions are missing", "damaged"],
  ["Unable to decode image", "damaged"],
  ["Unable to decode inline image", "damaged"],
  ["Dependent image isn't ready yet", "damaged"],
  ["getOperatorList - ignoring XObject", "damaged"],
  ["getOperatorList - ignoring errors during", "damaged"],
  ["getOperatorList - ignoring annotation data", "damaged"],
  ["_parsedAnnotations:", "damaged"],
];

const refuse = (reason) => process.exit(REFUSED[reason]);

/**
 * Ends the whole process at the time or memory limit. Runs in a thread of its
 * own: drawing blocks the main thread, and most of the memory is outside the
 * JavaScript heap, where no Node flag limits it. drawPage.ts has the same time
 * limit; this one also holds when the app itself is gone.
 */
const watchLimits = ({ timeLimitMs, maxMemoryBytes }) => {
  const stop = () => process.kill(process.pid, "SIGKILL");
  setTimeout(stop, timeLimitMs);
  setInterval(() => {
    if (process.memoryUsage.rss() > maxMemoryBytes) stop();
  }, MEMORY_CHECK_MS);
};

const readStdin = async () => {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    length += chunk.byteLength;
  }
  // PDF.js takes over the buffer, so it must not be one of Node's shared ones.
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

/** A picture that PDF.js could not decode is kept as an empty object. */
const hasEmptyPicture = (page) => {
  for (const objects of [page.objs, page.commonObjs]) {
    for (const [, data] of objects) {
      if (!data) return true;
      if (data.data && data.data.length === 0) return true;
    }
  }
  return false;
};

/** The best JPEG within the limit: less quality first, then fewer pixels. */
const encodeWithin = (canvas, createCanvas, maxOutputBytes) => {
  for (const quality of JPEG_QUALITIES) {
    const jpeg = canvas.toBuffer("image/jpeg", quality);
    if (jpeg.byteLength <= maxOutputBytes) return jpeg;
  }
  const quality = JPEG_QUALITIES[JPEG_QUALITIES.length - 1];
  for (let scale = SMALLER_STEP; ; scale *= SMALLER_STEP) {
    const width = Math.floor(canvas.width * scale);
    const height = Math.floor(canvas.height * scale);
    if (width < 1 || height < 1) return null;
    const smaller = createCanvas(width, height);
    const context = smaller.getContext("2d");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(canvas, 0, 0, width, height);
    const jpeg = smaller.toBuffer("image/jpeg", quality);
    if (jpeg.byteLength <= maxOutputBytes) return jpeg;
  }
};

/**
 * Drawing uses the outlines in the file or the fonts of PDF.js, so the canvas
 * package need not search this machine for fonts.
 */
const loadCanvas = () => {
  process.env.DISABLE_SYSTEM_FONTS_LOAD = "1";
  return import("@napi-rs/canvas");
};

const drawPage = async (limits) => {
  let missingPart = null;
  console.warn = (message) => {
    const text = String(message);
    const known = MISSING_PART_WARNINGS.find(([part]) => text.includes(part));
    if (known) missingPart ??= known[1];
  };
  console.log = () => undefined;
  console.error = () => undefined;

  const { createCanvas } = await loadCanvas();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdfjsFolder = path.dirname(
    createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
  );
  const assets = (name) => `${path.join(pdfjsFolder, name)}/`;
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
    path.join(pdfjsFolder, "legacy", "build", "pdf.worker.mjs"),
  ).href;

  const pdf = await readStdin();
  try {
    const document = await pdfjs.getDocument({
      data: pdf,
      cMapUrl: assets("cmaps"),
      cMapPacked: true,
      standardFontDataUrl: assets("standard_fonts"),
      wasmUrl: assets("wasm"),
      isEvalSupported: false,
      maxImageSize: limits.maxImagePixels,
      verbosity: pdfjs.VerbosityLevel.WARNINGS,
      // `stopAtErrors` stays off: with it, a picture over the limit is left
      // out without even a warning.
    }).promise;
    const page = await document.getPage(limits.pageIndex + 1);

    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(
      limits.dotsPerInch / 72,
      limits.maxSidePixels / Math.max(natural.width, natural.height),
    );
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(
      Math.max(1, Math.floor(viewport.width)),
      Math.max(1, Math.floor(viewport.height)),
    );
    await page.render({
      canvas,
      viewport,
      background: "#ffffff",
      // Comments and form fields are drawn: they can cover something.
      annotationMode: pdfjs.AnnotationMode.ENABLE,
    }).promise;

    if (missingPart) return refuse(missingPart);
    if (hasEmptyPicture(page)) return refuse("damaged");
    const jpeg = encodeWithin(canvas, createCanvas, limits.maxOutputBytes);
    if (!jpeg) return refuse("too_complex");
    process.stdout.write(jpeg, () => process.exit(0));
  } catch (error) {
    if (error?.name === "PasswordException") return refuse("unsupported");
    // An allocation or call depth that Node itself refused.
    if (error instanceof RangeError) return refuse("too_complex");
    return refuse(missingPart ?? "damaged");
  }
};

/** A PNG, JPEG or WebP file as one page, on white where it lets light through. */
const drawPicture = async (limits) => {
  const file = await readStdin();
  const header = readPictureHeader(file);
  if (header.refusal) return refuse(header.refusal);
  if (header.width * header.height > limits.maxImagePixels) {
    return refuse("too_complex");
  }

  const { createCanvas, loadImage } = await loadCanvas();
  let picture;
  try {
    // Its width and height are those after the camera's rotation.
    picture = await loadImage(file);
  } catch {
    return refuse("damaged");
  }
  const scale = Math.min(
    1,
    limits.maxSidePixels / Math.max(picture.width, picture.height),
  );
  const canvas = createCanvas(
    Math.max(1, Math.round(picture.width * scale)),
    Math.max(1, Math.round(picture.height * scale)),
  );
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  const jpeg = encodeWithin(canvas, createCanvas, limits.maxOutputBytes);
  if (!jpeg) return refuse("too_complex");
  process.stdout.write(jpeg, () => process.exit(0));
};

if (isMainThread) {
  const limits = JSON.parse(process.argv[2]);
  new Worker(fileURLToPath(import.meta.url), { workerData: limits });
  await (limits.source === "picture" ? drawPicture : drawPage)(limits);
} else {
  watchLimits(workerData);
}
