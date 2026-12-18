import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fetchAllRows } from "@/lib/pagedQuery";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import {
  decideFolderMove,
  type ScopeFolder,
} from "@/modules/documents/server/folderMove";

const RequestSchema = z.object({
  folderId: z.string().uuid(),
  destinationParentId: z.string().uuid().nullable(),
  dataRoomId: z.string().uuid().nullable().optional(),
});

type FolderRow = {
  id: string;
  name: string;
  workspace_id: string;
  parent_folder_id: string | null;
  data_room_id: string | null;
};

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const { folderId, destinationParentId } = parsed.data;
    const requestedDataRoomId = parsed.data.dataRoomId ?? null;

    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: folder, error: folderError } = await supabase
      .from("folders")
      .select("id, name, workspace_id, parent_folder_id, data_room_id")
      .eq("id", folderId)
      .maybeSingle();

    if (folderError || !folder) {
      return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    }

    const row = folder as FolderRow;
    const actualDataRoomId = row.data_room_id ?? null;
    if (
      (requestedDataRoomId && requestedDataRoomId !== actualDataRoomId) ||
      (!requestedDataRoomId && actualDataRoomId)
    ) {
      return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    }

    const workspaceId = row.workspace_id;
    const { data: canEdit, error: canEditError } = actualDataRoomId
      ? await supabase.rpc("can_edit_data_room", {
          ws: workspaceId,
          room_id: actualDataRoomId,
        })
      : await supabase.rpc("can_edit_workspace_documents", { ws: workspaceId });

    if (canEditError || !canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // No-op move.
    if ((row.parent_folder_id ?? null) === (destinationParentId ?? null)) {
      return NextResponse.json({ ok: true, folder: row });
    }

    // Validate destination parent (if any).
    if (destinationParentId) {
      const { data: dest, error: destError } = await supabase
        .from("folders")
        .select("id, workspace_id, data_room_id")
        .eq("id", destinationParentId)
        .maybeSingle();
      if (destError || !dest) {
        return NextResponse.json(
          { error: "Destination folder not found" },
          { status: 404 },
        );
      }
      const destWs = (dest as { workspace_id?: string }).workspace_id;
      const destRoom =
        (dest as { data_room_id?: string | null }).data_room_id ?? null;
      if (destWs !== workspaceId || destRoom !== actualDataRoomId) {
        return NextResponse.json(
          { error: "Destination folder not found" },
          { status: 404 },
        );
      }
      if (destinationParentId === folderId) {
        return NextResponse.json(
          { error: "Cannot move a folder into itself." },
          { status: 400 },
        );
      }
    }

    // The destination may not be the folder or below it, and may not hold a
    // folder of the same name. Both checks read the scope's whole folder list
    // (its workspace, in its room or outside every room), page by page in
    // id order; a list that could not load in full refuses the move.
    const decision = await decideFolderMove({
      folderId,
      folderName: row.name,
      destinationParentId,
      scopeFolders: fetchAllRows<ScopeFolder>((from, to) =>
        supabase
          .from("folders")
          .select("id, name, parent_folder_id")
          .eq("workspace_id", workspaceId)
          .filter(
            "data_room_id",
            actualDataRoomId ? "eq" : "is",
            actualDataRoomId,
          )
          .order("id", { ascending: true })
          .range(from, to),
      ),
    });
    if (!decision.ok) {
      if ("error" in decision) {
        console.error("[folders.move] scope folders did not load in full", {
          folderId,
          reason: decision.error.reason,
          cause: decision.error.cause,
        });
      }
      return NextResponse.json(decision.body, { status: decision.status });
    }

    const { data: updated, error: updateError } = await supabase
      .from("folders")
      .update({ parent_folder_id: destinationParentId })
      .eq("id", folderId)
      .select("*")
      .single();

    if (updateError || !updated) {
      if (updateError?.code === "23505") {
        return NextResponse.json(
          { error: "A folder with this name already exists in this location." },
          { status: 409 },
        );
      }
      console.error("[folders.move] update failed", updateError);
      return NextResponse.json(
        { error: "Unable to move folder" },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, folder: updated });
  } catch (err) {
    console.error("[folders.move] unexpected error", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
