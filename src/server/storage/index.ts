// R2 Storage Adapter - barrel export
export { type LogicalBucket } from "./r2Keys";
export {
  presignPutObject,
  presignGetObject,
  downloadToBuffer,
  putBuffer,
  deleteObject,
  deleteMany,
  deleteObjectsByPrefix,
  headObject,
} from "./r2";

export {
  getObjectByteLength,
  downloadToBufferBounded,
  openExactObjectStream,
} from "./boundedObject";

export { downloadObjectStream } from "./r2Stream";

export {
  createMultipartUpload,
  presignUploadPart,
  completeMultipartUpload,
  abortMultipartUpload,
  uploadMultipartPart,
} from "./r2Multipart";

export {
  ROOM_ZIP_ARCHIVE_BUCKET,
  ROOM_ZIP_DOWNLOAD_URL_TTL_SECONDS,
  roomZipJobPrefix,
  roomZipRunPrefix,
  roomZipArchivePath,
  roomZipScratchPath,
  putRoomZipScratch,
  readRoomZipScratch,
  readRoomZipScratchUpTo,
  deleteRoomZipRunObjects,
  deleteRoomZipScratchObjects,
  deleteRoomZipJobObjects,
  startRoomZipArchiveUpload,
  uploadRoomZipArchivePart,
  completeRoomZipArchiveUpload,
  abortRoomZipArchiveUpload,
  headRoomZipArchive,
  presignRoomZipArchive,
} from "./roomZipArchive";
