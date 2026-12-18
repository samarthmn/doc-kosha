import type { NextRequest } from "next/server";
import { usesSharedPublicLinkAccessDecision } from "@/lib/featureSwitches";
import {
  accessOrResponse,
  decidePublicLinkAccess,
} from "@/modules/public-links/server/accessDecision";
import { handleEvents, type EventsGate } from "./handler";
import { legacyEventsGate } from "./legacy";

const sharedEventsGate: EventsGate = async ({ req, ...input }) =>
  accessOrResponse(
    await decidePublicLinkAccess<"events">({
      operation: "events",
      request: req,
      ...input,
    }),
  );

export async function POST(req: NextRequest) {
  return handleEvents(
    req,
    usesSharedPublicLinkAccessDecision() ? sharedEventsGate : legacyEventsGate,
  );
}
