import "server-only";

import { z } from "zod";
import {
  signCookie,
  verifyCookie,
  type CookiePayload,
} from "@/server/cookieHelper";
import type { ServiceCaller } from "@/server/serviceCaller";
import type { LogicalBucket } from "./r2Keys";

/**
 * Signed intent for a single (presigned PUT) document upload. It is the
 * single-upload counterpart of the multipart intent: `/api/storage/upload-url`
 * issues it beside the presigned URL, and `/api/documents/finish-upload`
 * accepts it to prove that the server handed this storage path to this user
 * for this file (Sprint 3, task 12).
 *
 * Pre-AI, item 2: the signer takes an optional `ServiceCaller`. With it, the
 * intent also names the caller's audit actor (a member, `key:<id>` or
 * `grant:<id>`), and only the same caller can finish the upload: the session
 * path refuses such an intent, and the caller path refuses an intent without
 * it or with another actor. Without a caller the intent is exactly what it
 * was before.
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
  /** Set only on an intent signed for a caller. */
  callerActor: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("member"), userId: z.string().min(1) }),
      z.object({ type: z.literal("key"), ref: z.string().min(1) }),
      z.object({ type: z.literal("agent"), ref: z.string().min(1) }),
    ])
    .optional(),
});

type SingleUploadAssetKind = z.infer<typeof SingleUploadAssetKindSchema>;

/** The audit actor an intent signed for a caller names. */
export type UploadIntentCallerActor = ServiceCaller["actor"];

type SingleUploadIntent = {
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

/** What the intent names: who, never the key's display name. */
const intentCallerActor = (
  actor: UploadIntentCallerActor,
): UploadIntentCallerActor =>
  actor.type === "key" ? { type: "key", ref: actor.ref } : actor;

/** Same actor: same type and the same user id or reference. */
const sameCallerActor = (
  left: UploadIntentCallerActor,
  right: UploadIntentCallerActor,
): boolean => {
  if (left.type === "member" && right.type === "member") {
    return left.userId.toLowerCase() === right.userId.toLowerCase();
  }
  if (left.type === "member" || right.type === "member") return false;
  return left.type === right.type && left.ref === right.ref;
};

/**
 * Signs an intent. With `caller`, the intent must be for the caller's own
 * user and workspace, must not replace a document (replacement has no caller
 * path), and names the caller's actor. Throws on such a mismatch: it is a
 * programming error, never a user error.
 */
export const signSingleUploadIntent = (
  intent: SingleUploadIntent,
  caller?: ServiceCaller,
): string => {
  if (caller) {
    if (
      intent.userId.toLowerCase() !== caller.userId.toLowerCase() ||
      intent.workspaceId.toLowerCase() !== caller.workspaceId.toLowerCase() ||
      intent.replaceDocumentId !== null
    ) {
      throw new Error("Upload intent does not match its caller");
    }
  }
  const payload: CookiePayload = {
    ...intent,
    ...(caller ? { callerActor: intentCallerActor(caller.actor) } : {}),
    kind: "single-upload-intent",
    version: 1,
    exp: Date.now() + INTENT_TTL_MS,
  };
  return signCookie(payload);
};

/**
 * Verifies an intent's signature and expiry. Without `caller` (the session
 * path) an intent signed for a caller is refused. With `caller`, the intent
 * must have been signed for that same actor and user.
 */
export const verifySingleUploadIntent = (
  intentToken: string,
  caller?: ServiceCaller,
): SingleUploadIntent | null => {
  const payload = verifyCookie(intentToken);
  if (!payload) return null;

  const parsed = SingleUploadIntentPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;

  const callerActor = parsed.data.callerActor ?? null;
  if (caller) {
    if (
      !callerActor ||
      !sameCallerActor(callerActor, caller.actor) ||
      parsed.data.userId.toLowerCase() !== caller.userId.toLowerCase()
    ) {
      return null;
    }
  } else if (callerActor) {
    return null;
  }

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
