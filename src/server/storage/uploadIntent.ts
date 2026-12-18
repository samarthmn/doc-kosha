import "server-only";

import { z } from "zod";
import {
  signCookie,
  verifyCookie,
  type CookiePayload,
} from "@/server/cookieHelper";
import type { LogicalBucket } from "./r2Keys";

/**
 * Signed intent for a single (presigned PUT) document upload. It is the
 * single-upload counterpart of the multipart intent: `/api/storage/upload-url`
 * issues it beside the presigned URL, and `/api/documents/finish-upload`
 * accepts it to prove that the server handed this storage path to this user
 * for this file (Sprint 3, task 12).
 */

const SingleUploadAssetKindSchema = z.enum(["document", "data-room-document"]);

const SingleUploadIntentPayloadSchema = z.object({
  exp: z.number(),
  kind: z.literal("single-upload-intent"),
  version: z.literal(1),
  userId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  assetKind: SingleUploadAssetKindSchema,
  logicalBucket: z.string().min(1),
  storagePath: z.string().min(1).max(2048),
  filename: z.string().min(1).max(255),
  sizeBytes: z.number().int().positive(),
  replaceDocumentId: z.string().uuid().nullable(),
  currentDocumentSizeBytes: z.number().int().nonnegative().nullable(),
});

export type SingleUploadAssetKind = z.infer<typeof SingleUploadAssetKindSchema>;

export type SingleUploadIntent = {
  userId: string;
  workspaceId: string;
  assetKind: SingleUploadAssetKind;
  logicalBucket: LogicalBucket;
  storagePath: string;
  filename: string;
  sizeBytes: number;
  replaceDocumentId: string | null;
  currentDocumentSizeBytes: number | null;
};

// Long enough to finish (or retry finishing) after a slow upload; the
// presigned URL itself still expires after one hour.
const INTENT_TTL_MS = 24 * 60 * 60 * 1000;

export const signSingleUploadIntent = (intent: SingleUploadIntent): string => {
  const payload: CookiePayload = {
    ...intent,
    kind: "single-upload-intent",
    version: 1,
    exp: Date.now() + INTENT_TTL_MS,
  };
  return signCookie(payload);
};

export const verifySingleUploadIntent = (
  intentToken: string,
): SingleUploadIntent | null => {
  const payload = verifyCookie(intentToken);
  if (!payload) return null;

  const parsed = SingleUploadIntentPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;

  return {
    userId: parsed.data.userId,
    workspaceId: parsed.data.workspaceId,
    assetKind: parsed.data.assetKind,
    logicalBucket: parsed.data.logicalBucket as LogicalBucket,
    storagePath: parsed.data.storagePath,
    filename: parsed.data.filename,
    sizeBytes: parsed.data.sizeBytes,
    replaceDocumentId: parsed.data.replaceDocumentId,
    currentDocumentSizeBytes: parsed.data.currentDocumentSizeBytes,
  };
};
