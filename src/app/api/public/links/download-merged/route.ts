import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleMergedDownload, type MergedDownloadGate } from "./handler";
import { legacyMergedDownloadGate } from "./legacy";

export const maxDuration = 300;

const sharedMergedDownloadGate: MergedDownloadGate = async ({
  req,
  ...input
}) =>
  accessOrResponse(
    await decidePublicLinkAccess<"download-merged">({
      operation: "download-merged",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleMergedDownload(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedMergedDownloadGate
      : legacyMergedDownloadGate,
  );
}
