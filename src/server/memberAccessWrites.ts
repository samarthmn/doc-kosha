import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Database } from "@/types/generated/supabase";

/**
 * `MEMBER_ACCESS_WRITES`: `session` (default) changes who may open a room in
 * the owner's own session, so row-level security checks the change and the
 * audit log names the owner. `service` is the previous way, with the service
 * role; the routes check the owner on both ways. An unknown value means the
 * default.
 */
export const memberAccessWritesUseSession = (): boolean =>
  process.env.MEMBER_ACCESS_WRITES?.trim().toLowerCase() !== "service";

/** The client that writes `data_room_members` for a checked owner. */
export const memberAccessWriter = (
  sessionClient: SupabaseClient<Database>,
): SupabaseClient<Database> =>
  memberAccessWritesUseSession()
    ? sessionClient
    : createSupabaseServiceClient();
