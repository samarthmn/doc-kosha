import type { NextRequest } from "next/server";
import { handleMemberRoomZipStatus } from "@/modules/room-zip/server/routes";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleMemberRoomZipStatus(req);
}
