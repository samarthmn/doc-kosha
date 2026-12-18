import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleResolve, type ResolveGate } from "./handler";
import { legacyResolveGate } from "./legacy";

const sharedResolveGate: ResolveGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"resolve">({
      operation: "resolve",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleResolve(
    req,
    usesSharedPublicLinkAccessDecision()
      ? sharedResolveGate
      : legacyResolveGate,
  );
}
