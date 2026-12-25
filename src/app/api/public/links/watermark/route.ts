import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleWatermark, type WatermarkGate } from "./handler";
import { legacyWatermarkGate } from "./legacy";

const sharedWatermarkGate: WatermarkGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"watermark">({
      operation: "watermark",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleWatermark(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedWatermarkGate
      : legacyWatermarkGate,
  );
}
