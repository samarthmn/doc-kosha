import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleNdaSign, type NdaSignGate } from "./handler";
import { legacyNdaSignGate } from "./legacy";

const sharedNdaSignGate: NdaSignGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"nda.sign">({
      operation: "nda.sign",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleNdaSign(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedNdaSignGate
      : legacyNdaSignGate,
  );
}
