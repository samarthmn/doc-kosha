import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleOtp, type OtpGate } from "./handler";
import { legacyOtpGate } from "./legacy";

const sharedOtpGate: OtpGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"otp">({
      operation: "otp",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleOtp(
    req,
    usesSharedPublicLinkAccessDecision() ? sharedOtpGate : legacyOtpGate,
  );
}
