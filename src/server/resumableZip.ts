import { crc32 } from "node:zlib";

/**
 * A ZIP writer whose whole state fits in a small JSON object, so an archive
 * can be built over many short steps (the background room ZIP, task 16).
 *
 * - Entries are stored, never compressed (method 0), with UTF-8 names.
 * - A file whose bytes are all at hand gets a precomputed local header (CRC
 *   and size known up front). A streamed file gets a data descriptor: its
 *   local header carries no CRC, the descriptor after the data does. A
 *   streamed file may be paused and resumed between steps; its running CRC
 *   and byte count are part of the state.
 * - ZIP64 is written where needed: a file of 4 GiB or more, a local header
 *   past 4 GiB, or a central directory past 4 GiB or with 65,535 entries or
 *   more.
 *
 * The writer emits archive bytes through `onData` and each finished entry's
 * central-directory record through `onCentralRecord`; the caller keeps both
 * (the records are written again, in order, at the end). Nothing here does
 * I/O.
 */

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06064b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_SIGNATURE = 0x07064b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;

const ZIP64_EXTRA_FIELD_ID = 0x0001;
/** 32-bit fields at or above this value move to the ZIP64 extra field. */
export const ZIP32_LIMIT = 0xffffffff;
const ZIP16_LIMIT = 0xffff;

const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8_NAME = 0x0800;
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;
const METHOD_STORED = 0;
const MAX_NAME_BYTES = 0xffff;

/** A streamed entry that has started but not finished. */
export type ResumableZipOpenEntry = {
  name: string;
  /** Archive offset of the entry's local header. */
  headerOffset: number;
  /** The size the caller promised for the file. */
  expectedSize: number;
  /** Bytes of file data written so far. */
  written: number;
  /** CRC-32 of the bytes written so far. */
  crc: number;
  zip64: boolean;
  dosTime: number;
  dosDate: number;
};

/** Everything needed to carry on writing in a later step. */
export type ResumableZipState = {
  version: 1;
  /** Archive bytes emitted so far. */
  offset: number;
  /** Finished entries. */
  entryCount: number;
  /** Bytes of central-directory records emitted so far. */
  centralDirectoryBytes: number;
  /** File data written so far, over all entries. */
  dataBytes: number;
  open: ResumableZipOpenEntry | null;
  finished: boolean;
};

export const createResumableZipState = (): ResumableZipState => ({
  version: 1,
  offset: 0,
  entryCount: 0,
  centralDirectoryBytes: 0,
  dataBytes: 0,
  open: null,
  finished: false,
});

const isSafeSize = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Checks that a stored state has the expected shape. */
export const isResumableZipState = (
  value: unknown,
): value is ResumableZipState => {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<ResumableZipState>;
  if (state.version !== 1) return false;
  if (
    !isSafeSize(state.offset) ||
    !isSafeSize(state.entryCount) ||
    !isSafeSize(state.centralDirectoryBytes) ||
    !isSafeSize(state.dataBytes) ||
    typeof state.finished !== "boolean"
  ) {
    return false;
  }
  if (state.open === null) return true;
  const open = state.open as Partial<ResumableZipOpenEntry> | undefined;
  return Boolean(
    open &&
    typeof open.name === "string" &&
    isSafeSize(open.headerOffset) &&
    isSafeSize(open.expectedSize) &&
    isSafeSize(open.written) &&
    isSafeSize(open.crc) &&
    typeof open.zip64 === "boolean" &&
    isSafeSize(open.dosTime) &&
    isSafeSize(open.dosDate),
  );
};

/** MS-DOS date and time of a moment (UTC; two-second resolution). */
export const toDosDateTime = (
  date: Date,
): { dosTime: number; dosDate: number } => {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  return {
    dosTime:
      (date.getUTCHours() << 11) |
      (date.getUTCMinutes() << 5) |
      Math.floor(date.getUTCSeconds() / 2),
    dosDate:
      ((year - 1980) << 9) |
      ((date.getUTCMonth() + 1) << 5) |
      date.getUTCDate(),
  };
};

const encodeName = (name: string): Buffer => {
  const normalized = name.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) {
    throw new Error("ZIP entry name is empty or invalid");
  }
  const bytes = Buffer.from(normalized, "utf8");
  if (bytes.byteLength > MAX_NAME_BYTES) {
    throw new Error("ZIP entry name is too long");
  }
  return bytes;
};

const writeUInt64 = (buffer: Buffer, value: number, offset: number): void => {
  buffer.writeBigUInt64LE(BigInt(value), offset);
};

const clamp32 = (value: number): number =>
  value >= ZIP32_LIMIT ? ZIP32_LIMIT : value;

/** The local header of an entry. Sizes of 0 when a descriptor follows. */
const localHeader = (params: {
  nameBytes: Buffer;
  crc: number;
  size: number;
  descriptor: boolean;
  zip64: boolean;
  dosTime: number;
  dosDate: number;
}): Buffer => {
  const extra = params.zip64 ? Buffer.alloc(20) : Buffer.alloc(0);
  if (params.zip64) {
    extra.writeUInt16LE(ZIP64_EXTRA_FIELD_ID, 0);
    extra.writeUInt16LE(16, 2);
    // A descriptor carries the real sizes; the header's are then zero.
    writeUInt64(extra, params.descriptor ? 0 : params.size, 4);
    writeUInt64(extra, params.descriptor ? 0 : params.size, 12);
  }
  const header = Buffer.alloc(30);
  header.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(params.zip64 ? VERSION_ZIP64 : VERSION_DEFAULT, 4);
  header.writeUInt16LE(
    FLAG_UTF8_NAME | (params.descriptor ? FLAG_DATA_DESCRIPTOR : 0),
    6,
  );
  header.writeUInt16LE(METHOD_STORED, 8);
  header.writeUInt16LE(params.dosTime, 10);
  header.writeUInt16LE(params.dosDate, 12);
  header.writeUInt32LE(params.descriptor ? 0 : params.crc >>> 0, 14);
  const headerSize = params.zip64
    ? ZIP32_LIMIT
    : params.descriptor
      ? 0
      : params.size;
  header.writeUInt32LE(headerSize, 18);
  header.writeUInt32LE(headerSize, 22);
  header.writeUInt16LE(params.nameBytes.byteLength, 26);
  header.writeUInt16LE(extra.byteLength, 28);
  return Buffer.concat([header, params.nameBytes, extra]);
};

const dataDescriptor = (crc: number, size: number, zip64: boolean): Buffer => {
  const descriptor = Buffer.alloc(zip64 ? 24 : 16);
  descriptor.writeUInt32LE(DATA_DESCRIPTOR_SIGNATURE, 0);
  descriptor.writeUInt32LE(crc >>> 0, 4);
  if (zip64) {
    writeUInt64(descriptor, size, 8);
    writeUInt64(descriptor, size, 16);
  } else {
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
  }
  return descriptor;
};

const centralRecord = (params: {
  nameBytes: Buffer;
  crc: number;
  size: number;
  headerOffset: number;
  descriptor: boolean;
  zip64Header: boolean;
  dosTime: number;
  dosDate: number;
}): Buffer => {
  const sizeOverflows = params.size >= ZIP32_LIMIT;
  const offsetOverflows = params.headerOffset >= ZIP32_LIMIT;
  const extraFields: number[] = [];
  if (sizeOverflows) extraFields.push(params.size, params.size);
  if (offsetOverflows) extraFields.push(params.headerOffset);
  const extra =
    extraFields.length > 0
      ? Buffer.alloc(4 + extraFields.length * 8)
      : Buffer.alloc(0);
  if (extraFields.length > 0) {
    extra.writeUInt16LE(ZIP64_EXTRA_FIELD_ID, 0);
    extra.writeUInt16LE(extraFields.length * 8, 2);
    extraFields.forEach((value, index) =>
      writeUInt64(extra, value, 4 + index * 8),
    );
  }
  const needsZip64 = params.zip64Header || sizeOverflows || offsetOverflows;
  const record = Buffer.alloc(46);
  record.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
  record.writeUInt16LE(needsZip64 ? VERSION_ZIP64 : VERSION_DEFAULT, 4);
  record.writeUInt16LE(needsZip64 ? VERSION_ZIP64 : VERSION_DEFAULT, 6);
  record.writeUInt16LE(
    FLAG_UTF8_NAME | (params.descriptor ? FLAG_DATA_DESCRIPTOR : 0),
    8,
  );
  record.writeUInt16LE(METHOD_STORED, 10);
  record.writeUInt16LE(params.dosTime, 12);
  record.writeUInt16LE(params.dosDate, 14);
  record.writeUInt32LE(params.crc >>> 0, 16);
  record.writeUInt32LE(clamp32(params.size), 20);
  record.writeUInt32LE(clamp32(params.size), 24);
  record.writeUInt16LE(params.nameBytes.byteLength, 28);
  record.writeUInt16LE(extra.byteLength, 30);
  record.writeUInt16LE(0, 32); // comment length
  record.writeUInt16LE(0, 34); // disk number start
  record.writeUInt16LE(0, 36); // internal attributes
  record.writeUInt32LE(0, 38); // external attributes
  record.writeUInt32LE(clamp32(params.headerOffset), 42);
  return Buffer.concat([record, params.nameBytes, extra]);
};

/**
 * The records after the central directory: ZIP64 end record and locator when
 * needed, then the classic end record.
 */
export const buildEndOfCentralDirectory = (params: {
  entryCount: number;
  centralDirectoryOffset: number;
  centralDirectoryBytes: number;
}): Buffer => {
  const { entryCount, centralDirectoryOffset, centralDirectoryBytes } = params;
  const zip64 =
    entryCount >= ZIP16_LIMIT ||
    centralDirectoryOffset >= ZIP32_LIMIT ||
    centralDirectoryBytes >= ZIP32_LIMIT;
  const parts: Buffer[] = [];
  if (zip64) {
    const zip64EndOffset = centralDirectoryOffset + centralDirectoryBytes;
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
    writeUInt64(end64, 44, 4);
    end64.writeUInt16LE(VERSION_ZIP64, 12);
    end64.writeUInt16LE(VERSION_ZIP64, 14);
    end64.writeUInt32LE(0, 16);
    end64.writeUInt32LE(0, 20);
    writeUInt64(end64, entryCount, 24);
    writeUInt64(end64, entryCount, 32);
    writeUInt64(end64, centralDirectoryBytes, 40);
    writeUInt64(end64, centralDirectoryOffset, 48);
    parts.push(end64);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_SIGNATURE, 0);
    locator.writeUInt32LE(0, 4);
    writeUInt64(locator, zip64EndOffset, 8);
    locator.writeUInt32LE(1, 16);
    parts.push(locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Math.min(entryCount, ZIP16_LIMIT), 8);
  end.writeUInt16LE(Math.min(entryCount, ZIP16_LIMIT), 10);
  end.writeUInt32LE(clamp32(centralDirectoryBytes), 12);
  end.writeUInt32LE(clamp32(centralDirectoryOffset), 16);
  end.writeUInt16LE(0, 20);
  parts.push(end);
  return Buffer.concat(parts);
};

export type ResumableZipWriterOptions = {
  /** Archive bytes, in order. */
  onData: (bytes: Buffer) => void;
  /** One finished entry's central-directory record, in order. */
  onCentralRecord: (record: Buffer) => void;
};

export class ResumableZipWriter {
  private state: ResumableZipState;
  private readonly onData: (bytes: Buffer) => void;
  private readonly onCentralRecord: (record: Buffer) => void;

  constructor(
    state: ResumableZipState | null,
    options: ResumableZipWriterOptions,
  ) {
    this.state = state
      ? { ...state, open: state.open ? { ...state.open } : null }
      : createResumableZipState();
    this.onData = options.onData;
    this.onCentralRecord = options.onCentralRecord;
  }

  /** A copy of the state to store between steps. */
  snapshot(): ResumableZipState {
    return {
      ...this.state,
      open: this.state.open ? { ...this.state.open } : null,
    };
  }

  get openEntry(): ResumableZipOpenEntry | null {
    return this.state.open ? { ...this.state.open } : null;
  }

  private emit(bytes: Buffer): void {
    if (bytes.byteLength === 0) return;
    this.state.offset += bytes.byteLength;
    this.onData(bytes);
  }

  private emitCentral(record: Buffer): void {
    this.state.entryCount += 1;
    this.state.centralDirectoryBytes += record.byteLength;
    this.onCentralRecord(record);
  }

  private assertWritable(): void {
    if (this.state.finished) throw new Error("ZIP archive is finished");
  }

  /** Adds a whole file at once, with a precomputed header. */
  addFile(name: string, data: Uint8Array, modifiedAt: Date): void {
    this.assertWritable();
    if (this.state.open) throw new Error("A streamed ZIP entry is still open");
    const nameBytes = encodeName(name);
    const crc = crc32(data) >>> 0;
    const size = data.byteLength;
    const zip64 = size >= ZIP32_LIMIT;
    const headerOffset = this.state.offset;
    const { dosTime, dosDate } = toDosDateTime(modifiedAt);
    this.emit(
      localHeader({
        nameBytes,
        crc,
        size,
        descriptor: false,
        zip64,
        dosTime,
        dosDate,
      }),
    );
    this.emit(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    this.state.dataBytes += size;
    this.emitCentral(
      centralRecord({
        nameBytes,
        crc,
        size,
        headerOffset,
        descriptor: false,
        zip64Header: zip64,
        dosTime,
        dosDate,
      }),
    );
  }

  /** Starts a streamed file of a known size; its data follows. */
  beginFile(name: string, expectedSize: number, modifiedAt: Date): void {
    this.assertWritable();
    if (this.state.open) throw new Error("A streamed ZIP entry is still open");
    if (!isSafeSize(expectedSize)) throw new Error("Invalid ZIP entry size");
    const nameBytes = encodeName(name);
    const zip64 = expectedSize >= ZIP32_LIMIT;
    const headerOffset = this.state.offset;
    const { dosTime, dosDate } = toDosDateTime(modifiedAt);
    this.emit(
      localHeader({
        nameBytes,
        crc: 0,
        size: 0,
        descriptor: true,
        zip64,
        dosTime,
        dosDate,
      }),
    );
    this.state.open = {
      name,
      headerOffset,
      expectedSize,
      written: 0,
      crc: 0,
      zip64,
      dosTime,
      dosDate,
    };
  }

  /** Writes the next bytes of the open streamed file. */
  writeFileData(chunk: Uint8Array): void {
    this.assertWritable();
    const open = this.state.open;
    if (!open) throw new Error("No streamed ZIP entry is open");
    if (chunk.byteLength === 0) return;
    if (open.written + chunk.byteLength > open.expectedSize) {
      throw new Error("ZIP entry is larger than its expected size");
    }
    open.crc = crc32(chunk, open.crc) >>> 0;
    open.written += chunk.byteLength;
    this.state.dataBytes += chunk.byteLength;
    this.emit(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }

  /** Ends the open streamed file: data descriptor and central record. */
  endFile(): void {
    this.assertWritable();
    const open = this.state.open;
    if (!open) throw new Error("No streamed ZIP entry is open");
    if (open.written !== open.expectedSize) {
      throw new Error("ZIP entry is smaller than its expected size");
    }
    this.emit(dataDescriptor(open.crc, open.written, open.zip64));
    this.emitCentral(
      centralRecord({
        nameBytes: encodeName(open.name),
        crc: open.crc,
        size: open.written,
        headerOffset: open.headerOffset,
        descriptor: true,
        zip64Header: open.zip64,
        dosTime: open.dosTime,
        dosDate: open.dosDate,
      }),
    );
    this.state.open = null;
  }

  /**
   * Ends the archive. `centralDirectory` must be every central record the
   * writer emitted, in order (`centralDirectoryBytes` long). Emits them and
   * the end records.
   */
  finish(centralDirectory: Iterable<Uint8Array>): void {
    this.assertWritable();
    if (this.state.open) throw new Error("A streamed ZIP entry is still open");
    const centralDirectoryOffset = this.state.offset;
    let emitted = 0;
    for (const chunk of centralDirectory) {
      emitted += chunk.byteLength;
      this.emit(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
    if (emitted !== this.state.centralDirectoryBytes) {
      throw new Error("Central directory does not match the written entries");
    }
    this.emit(
      buildEndOfCentralDirectory({
        entryCount: this.state.entryCount,
        centralDirectoryOffset,
        centralDirectoryBytes: emitted,
      }),
    );
    this.state.finished = true;
  }
}
