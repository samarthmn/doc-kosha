import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleSignedUrl, type SignedUrlGate } from "./handler";
import { legacySignedUrlGate } from "./legacy";

// resolvePublicDirectAsset can synchronously force-repair a missing converted
// asset (a full conversion, up to DOCUMENT_CONVERSION_TIMEOUT_MS); the default
// function duration would kill it mid-claim like the sibling download routes.
export const maxDuration = 180;

const sharedSignedUrlGate: SignedUrlGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"signed-url">({
      operation: "signed-url",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleSignedUrl(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedSignedUrlGate
      : legacySignedUrlGate,
  );
}
