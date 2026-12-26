import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  isLifecycleProcessorAuthorizationHeader,
  processLifecycleEmailJobs,
} from "@/modules/lifecycle-email/server";
import { processWorkspaceCleanupJobs } from "@/server/jobs";
import { lifecycleModuleHandlers } from "../handlers";

export const dynamic = "force-dynamic";
// The emails plus one clean-up step must fit.
export const maxDuration = 300;

/** Clean-ups start within this time; the next call goes on. */
const WORKSPACE_CLEANUP_BUDGET_MS = 10_000;

const requestSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    includeBackfills: z.boolean().optional(),
    includeInactiveSweep: z.boolean().optional(),
  })
  .optional();

const unauthorized = (): NextResponse =>
  NextResponse.json({ error: "Unauthorized" }, { status: 401 });

const isAuthorized = (req: NextRequest): boolean =>
  isLifecycleProcessorAuthorizationHeader(req.headers.get("authorization"));

const processEmails = async (
  args?: z.infer<typeof requestSchema>,
): Promise<NextResponse> => {
  try {
    const result = await processLifecycleEmailJobs(
      lifecycleModuleHandlers,
      args,
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    console.error("[lifecycle/process] failed", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
};

/**
 * Files of deleted workspaces are removed from here, because this call is made
 * on every installation, also with BACKGROUND_JOBS=off. It neither depends on
 * the emails nor changes their answer.
 */
const runProcessor = async (
  args?: z.infer<typeof requestSchema>,
): Promise<NextResponse> => {
  const answer = await processEmails(args);
  // Never throws.
  await processWorkspaceCleanupJobs({ budgetMs: WORKSPACE_CLEANUP_BUDGET_MS });
  return answer;
};

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return unauthorized();
  }

  return runProcessor();
}

export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) {
    return unauthorized();
  }

  const body = await req.json().catch(() => ({}));
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  return runProcessor(parsed.data);
}
