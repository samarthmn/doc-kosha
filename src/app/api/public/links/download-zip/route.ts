import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleZipDownload, type ZipDownloadGate } from "./handler";
import { legacyZipDownloadGate } from "./legacy";

export const maxDuration = 300;

const sharedZipDownloadGate: ZipDownloadGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"download-zip">({
      operation: "download-zip",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleZipDownload(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedZipDownloadGate
      : legacyZipDownloadGate,
  );
}
