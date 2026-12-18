import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { installJobExtensionBridge } from "@/extensions/jobBridge";
import { BACKGROUND_JOB_STEP_TIME_BUDGET_MS } from "@/lib/constants";
import { backgroundJobsEnabled } from "@/lib/featureSwitches";
import { isLifecycleProcessorAuthorizationHeader } from "@/modules/lifecycle-email/server";
import { JOB_PROCESS_MAX_BUDGET_MS, processDueJobs } from "@/server/jobs";

export const dynamic = "force-dynamic";
// The claim window (at most 60 s) plus the longest step (a conversion,
// 165 s) must fit.
export const maxDuration = 300;

/**
 * The background job tick. The existing cron job calls the
 * `lifecycle-email-worker` function every minute, and the function calls this
 * route with the existing processor secret (`Authorization: Bearer ...`).
 *
 * By default it answers 202 at once and works after the response, so the
 * caller never waits on a conversion. `wait: true` works first and returns
 * the counts (for local runs and tests).
 */
const requestSchema = z
  .object({
    budgetMs: z.number().int().min(0).max(JOB_PROCESS_MAX_BUDGET_MS).optional(),
    wait: z.boolean().optional(),
  })
  .strict();

const unauthorized = (): NextResponse =>
  NextResponse.json({ error: "Unauthorized" }, { status: 401 });

export async function POST(req: NextRequest) {
  if (
    !isLifecycleProcessorAuthorizationHeader(req.headers.get("authorization"))
  ) {
    return unauthorized();
  }

  const body: unknown = await req.json().catch(() => ({}));
  const parsed = requestSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  if (!backgroundJobsEnabled()) {
    return NextResponse.json({ ok: true, disabled: true });
  }

  const budgetMs = parsed.data.budgetMs ?? BACKGROUND_JOB_STEP_TIME_BUDGET_MS;
  installJobExtensionBridge();

  if (parsed.data.wait) {
    try {
      const result = await processDueJobs({ budgetMs });
      return NextResponse.json({ ok: true, ...result });
    } catch (error) {
      console.error("[jobs/process] failed", error);
      return NextResponse.json({ error: "Server error" }, { status: 500 });
    }
  }

  after(async () => {
    try {
      const result = await processDueJobs({ budgetMs });
      if (result.claimed > 0) console.info("[jobs/process] tick", result);
    } catch (error) {
      console.error("[jobs/process] failed", error);
    }
  });
  return NextResponse.json({ ok: true, accepted: true }, { status: 202 });
}
