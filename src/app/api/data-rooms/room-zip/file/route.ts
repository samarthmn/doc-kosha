import type { NextRequest } from "next/server";
import { handleMemberRoomZipFile } from "@/modules/room-zip/server/routes";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleMemberRoomZipFile(req);
}
