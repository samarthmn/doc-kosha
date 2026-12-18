import { NextResponse } from "next/server";
import { z } from "zod";
import { installJobExtensionBridge } from "@/extensions/jobBridge";
import { BACKGROUND_JOB_STEP_TIME_BUDGET_MS } from "@/lib/constants";
import { getDeploymentEnv } from "@/lib/deployment";
import {
  backgroundJobsEnabled,
  stagingJobOperators,
} from "@/lib/featureSwitches";
import { createSupabaseServerClient } from "@/lib/supabase/serverClient";
import {
  decideJobControlAccess,
  JOB_PROCESS_MAX_BUDGET_MS,
  jobsNow,
  makeJobDueNow,
  processDueJobs,
  setSimulatedJobDate,
} from "@/server/jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Job time controls, staging only: "run now" and a simulated date. Refused
 * on every other deployment (production and local answer 404) and for every
 * signed-in user not listed in `STAGING_JOB_OPERATORS`.
 */
const bodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("run-now"),
      /** Only this job; without it, whatever is due. */
      jobId: z.string().uuid().optional(),
      budgetMs: z
        .number()
        .int()
        .min(0)
        .max(JOB_PROCESS_MAX_BUDGET_MS)
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("set-date"),
      /** ISO date-time in the future, or null for real time. */
      date: z.string().datetime({ offset: true }).nullable(),
    })
    .strict(),
]);

const authorize = async (): Promise<NextResponse | null> => {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const decision = decideJobControlAccess({
    deployment: getDeploymentEnv(),
    operators: stagingJobOperators(),
    user: user ? { id: user.id, email: user.email ?? null } : null,
  });
  if (decision.allowed) return null;
  const error =
    decision.status === 404
      ? "Not found"
      : decision.status === 401
        ? "Unauthorized"
        : "Forbidden";
  return NextResponse.json({ error }, { status: decision.status });
};

export async function GET() {
  const refused = await authorize();
  if (refused) return refused;
  try {
    const now = await jobsNow();
    return NextResponse.json({
      now: now.toISOString(),
      enabled: backgroundJobsEnabled(),
    });
  } catch (error) {
    console.error("[jobs/control] failed to read the job clock", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const refused = await authorize();
  if (refused) return refused;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const body = parsed.data;

  try {
    if (body.action === "set-date") {
      const date = body.date ? new Date(body.date) : null;
      if (date && date.getTime() <= Date.now()) {
        return NextResponse.json(
          { error: "The simulated date must be in the future" },
          { status: 400 },
        );
      }
      const clock = await setSimulatedJobDate(date);
      console.info("[jobs/control] job clock set", clock);
      return NextResponse.json({ ok: true, ...clock });
    }

    if (!backgroundJobsEnabled()) {
      return NextResponse.json(
        { error: "Background jobs are switched off" },
        { status: 409 },
      );
    }
    // A waiting job becomes due now; a running job whose lease expired is
    // due already. Either way the tick below claims only this job.
    if (body.jobId) await makeJobDueNow(body.jobId);
    installJobExtensionBridge();
    const result = await processDueJobs({
      budgetMs: body.budgetMs ?? BACKGROUND_JOB_STEP_TIME_BUDGET_MS,
      jobId: body.jobId,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    console.error("[jobs/control] failed", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
