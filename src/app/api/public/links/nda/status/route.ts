import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleNdaStatus, type NdaStatusGate } from "./handler";
import { legacyNdaStatusGate } from "./legacy";

const sharedNdaStatusGate: NdaStatusGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"nda.status">({
      operation: "nda.status",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleNdaStatus(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedNdaStatusGate
      : legacyNdaStatusGate,
  );
}
