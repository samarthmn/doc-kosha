import { handleFeedbackExportRequest } from "@/modules/feedback/server/listFeedback";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";

export async function GET(req: Request) {
  return handleFeedbackExportRequest(req, { createSupabaseServerClient });
}
