import { after, NextResponse, type NextRequest } from "next/server";
import { runExtensionHook } from "@/extensions/server";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import {
  createRoomWithTree,
  parseCreateRoomWithTreeInput,
} from "@/modules/data-rooms/server/createRoomWithTree";

// POST /api/data-rooms/create
// Body: { workspaceId, requestKey, name, description?, folders?: [{ key, parentKey, name }] }
// Creates the room and its folder tree in one transaction for the signed-in
// user. A repeated requestKey returns the first room (200, replayed: true).
// No screen calls this route yet; the "New data room" dialog is unchanged.
export async function POST(req: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json(
        { error: "Unauthorized", code: "UNAUTHORIZED" },
        { status: 401 },
      );
    }

    const body: unknown = await req.json().catch(() => null);
    const parsed = parseCreateRoomWithTreeInput(body);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.message, code: parsed.code },
        { status: parsed.status },
      );
    }

    const result = await createRoomWithTree(parsed.input, {
      type: "member",
      userId: user.id,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message, code: result.code },
        { status: result.status },
      );
    }

    const event = result.event;
    if (event) {
      // After the response; runExtensionHook logs and swallows every error.
      after(() => runExtensionHook(event.point, event.payload));
    }

    return NextResponse.json(
      {
        room: result.room,
        folders: result.folders,
        replayed: result.replayed,
      },
      { status: result.replayed ? 200 : 201 },
    );
  } catch (error) {
    console.error("[data-rooms/create] unexpected error", error);
    return NextResponse.json(
      { error: "Server error", code: "SERVER_ERROR" },
      { status: 500 },
    );
  }
}
