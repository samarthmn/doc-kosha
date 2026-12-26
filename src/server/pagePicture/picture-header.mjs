// The size of a PNG, JPEG or WebP file from its header, before anything is
// decoded: a small file can unpack to gigabytes. It also notices a file that
// stops too early, because the canvas library draws such a picture with a part
// of it empty and reports nothing.
import { Buffer } from "node:buffer";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_END = Buffer.from([0xff, 0xd9]);

const damaged = { refusal: "damaged" };
const unsupported = { refusal: "unsupported" };

const sized = (width, height) =>
  width > 0 && height > 0 ? { width, height } : damaged;

/** @param {Buffer} file */
const readPng = (file) => {
  if (file.length < 33 || file.toString("latin1", 12, 16) !== "IHDR") {
    return damaged;
  }
  const size = sized(file.readUInt32BE(16), file.readUInt32BE(20));
  for (let at = 8; at + 12 <= file.length;) {
    if (file.toString("latin1", at + 4, at + 8) === "IEND") return size;
    at += 12 + file.readUInt32BE(at);
  }
  return damaged;
};

/** @param {Buffer} file */
const readJpeg = (file) => {
  let size = null;
  for (let at = 2; at + 4 <= file.length;) {
    if (file[at] !== 0xff) return damaged;
    const marker = file[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    // The picture data starts here; it has to have an end too.
    if (marker === 0xda) {
      return size && file.lastIndexOf(JPEG_END) > at ? size : damaged;
    }
    const isFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isFrame) {
      if (at + 9 > file.length) return damaged;
      size = sized(file.readUInt16BE(at + 7), file.readUInt16BE(at + 5));
      if (size.refusal) return size;
    }
    at += 2 + file.readUInt16BE(at + 2);
  }
  return damaged;
};

/** @param {Buffer} file */
const readWebp = (file) => {
  if (file.length < 20 || 8 + file.readUInt32LE(4) > file.length) {
    return damaged;
  }
  // The largest size counts: a wrong one in one place must not hide another.
  let width = 0;
  let height = 0;
  const add = (w, h) => {
    width = Math.max(width, w);
    height = Math.max(height, h);
  };
  for (let at = 12; at + 8 <= file.length;) {
    const type = file.toString("latin1", at, at + 4);
    const length = file.readUInt32LE(at + 4);
    const data = at + 8;
    if (data + 10 <= file.length) {
      if (type === "VP8X") {
        add(file.readUIntLE(data + 4, 3) + 1, file.readUIntLE(data + 7, 3) + 1);
      } else if (type === "VP8 ") {
        add(
          file.readUInt16LE(data + 6) & 0x3fff,
          file.readUInt16LE(data + 8) & 0x3fff,
        );
      } else if (type === "VP8L") {
        const bits = file.readUInt32LE(data + 1);
        add((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
    }
    at = data + length + (length % 2);
  }
  return sized(width, height);
};

/**
 * `{ width, height }` in pixels as stored, before the camera's rotation, or
 * `{ refusal }`. The bytes decide the type, not the file's name.
 *
 * @param {Uint8Array} bytes
 */
export const readPictureHeader = (bytes) => {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.subarray(0, 8).equals(PNG_SIGNATURE)) return readPng(file);
  if (file[0] === 0xff && file[1] === 0xd8) return readJpeg(file);
  if (
    file.toString("latin1", 0, 4) === "RIFF" &&
    file.toString("latin1", 8, 12) === "WEBP"
  ) {
    return readWebp(file);
  }
  return file.length === 0 ? damaged : unsupported;
};
