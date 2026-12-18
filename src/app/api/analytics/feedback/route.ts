import { handleFeedbackListRequest } from "@/modules/feedback/server/listFeedback";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";

export async function GET(req: Request) {
  return handleFeedbackListRequest(req, { createSupabaseServerClient });
}
