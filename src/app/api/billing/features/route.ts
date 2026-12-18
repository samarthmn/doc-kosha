import { handleWorkspaceFeaturesRequest } from "@/modules/billing/server/featureAccess";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";

export async function GET(req: Request) {
  return handleWorkspaceFeaturesRequest(req, { createSupabaseServerClient });
}
