import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleDownload, type DownloadGate } from "./handler";
import { legacyDownloadGate } from "./legacy";

export const maxDuration = 180;

const sharedDownloadGate: DownloadGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"download">({
      operation: "download",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleDownload(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedDownloadGate
      : legacyDownloadGate,
  );
}
