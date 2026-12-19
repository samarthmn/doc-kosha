import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isLifecycleProcessorAuthorizationHeader } from "@/modules/lifecycle-email/server";
import { listDeadJobs } from "@/server/jobs";

export const dynamic = "force-dynamic";

/**
 * The dead list, for whoever runs the deployment and holds the processor
 * secret. Per dead job: id, type, workspace id, attempts, error code, safe
 * reason, created / last-run / dead times and the saved progress. Never the
 * payload, an email address or a raw error.
 *
 *   curl -H "Authorization: Bearer $LIFECYCLE_PROCESSOR_SECRET" \
 *     "$APP_URL/api/internal/jobs/dead?limit=50&type=document.convert"
 */
const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  type: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/)
    .optional(),
});

export async function GET(req: NextRequest) {
  if (
    !isLifecycleProcessorAuthorizationHeader(req.headers.get("authorization"))
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const parsed = querySchema.safeParse({
    limit: req.nextUrl.searchParams.get("limit") ?? undefined,
    type: req.nextUrl.searchParams.get("type") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  try {
    const jobs = await listDeadJobs({
      limit: parsed.data.limit ?? 100,
      type: parsed.data.type,
    });
    return NextResponse.json(
      { jobs },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[jobs/dead] failed", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
