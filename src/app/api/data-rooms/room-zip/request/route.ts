import type { NextRequest } from "next/server";
import { handleMemberRoomZipRequest } from "@/modules/room-zip/server/routes";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  return handleMemberRoomZipRequest(req);
}
