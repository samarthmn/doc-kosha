import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleFileRequest, type FileGate } from "./handler";
import { legacyFileGate } from "./legacy";

export const maxDuration = 180;
export const runtime = "nodejs";

const sharedFileGate: FileGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"file">({
      operation: "file",
      request: req,
      ...input,
    }),
  );

const gate = (): FileGate =>
  usesSharedPublicLinkAccessDecision() ? sharedFileGate : legacyFileGate;

export async function GET(req: NextRequest) {
  return handleFileRequest(req, gate());
}

export async function HEAD(req: NextRequest) {
  return handleFileRequest(req, gate(), { isHead: true });
}
