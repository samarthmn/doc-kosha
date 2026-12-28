import type { SupabaseClient } from "@supabase/supabase-js";
import { usesSessionForMemberAccessWrites } from "@/lib/changedPathSwitches";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import type { Database } from "@/types/generated/supabase";

/** The client that writes `data_room_members` for a checked owner. */
export const memberAccessWriter = (
  sessionClient: SupabaseClient<Database>,
): SupabaseClient<Database> =>
  usesSessionForMemberAccessWrites()
    ? sessionClient
    : createSupabaseServiceClient();
