import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  CONVERTED_STORAGE_BUCKET_NAME,
  STORAGE_BUCKET_NAME,
} from "../../src/lib/constants";
import { describeConversionFailure } from "../../src/lib/conversionFailure";
import type { Database } from "../../src/types/generated/supabase";
import { getAuthUserIdByEmail } from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { provisionCoreWorkspace } from "./helpers/provision";
import {
  localSql,
  withFailedFailureRecordWrite,
  withSlowSecondRead,
} from "./helpers/readFault";
import { putTestObject, readTestObject } from "./helpers/storage";

// Sprint 3 (DK-70), task 10: the job tick and the dead list need the
// processor secret; the time controls do not exist outside staging; a job
// with no handler ends in the dead list with a safe reason and no payload;
// a conversion retry left waiting by a passing failure
// recovers on the next run with no second upload; a file that cannot be
// converted stops with its safe reason on the document screens.

const BACKGROUND_JOBS_OFF = process.env.BACKGROUND_JOBS === "off";

type Service = ReturnType<typeof createClient<Database>>;
let service: Service | null = null;
const db = (): Service => {
  if (service) return service;
  const env = getE2EEnv();
  service = createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  return service;
};

const processorSecrets = (): string[] => {
  const secrets = [
    process.env.LIFECYCLE_PROCESSOR_SECRET,
    process.env.COOKIE_SECRET,
  ].filter((value): value is string => Boolean(value));
  try {
    const text = readFileSync(".env.local", "utf8");
    for (const key of ["LIFECYCLE_PROCESSOR_SECRET", "COOKIE_SECRET"]) {
      const match = text.match(new RegExp(`^${key}=["']?([^"'\\n]+)`, "m"));
      if (match) secrets.push(match[1]);
    }
  } catch {
    // no local env file
  }
  return secrets;
};

type JobRow = {
  status: string;
  attempts: number;
  steps: number;
  last_error_code: string | null;
};
const jobRow = async (id: string): Promise<JobRow> =>
  (
    await db()
      .from("background_jobs" as never)
      .select("status, attempts, steps, last_error_code")
      .eq("id", id)
      .single()
  ).data as unknown as JobRow;

const enqueue = async (args: {
  type: string;
  workspaceId: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
}) => {
  const { data, error } = await db().rpc(
    "enqueue_background_job" as never,
    {
      p_type: args.type,
      p_workspace_id: args.workspaceId,
      p_payload: args.payload,
      p_actor: { type: "system", ref: "e2e" },
      p_idempotency_key: `ground-floor-jobs:${randomUUID()}`,
      p_max_attempts: args.maxAttempts ?? null,
    } as never,
  );
  if (error) throw new Error(error.message);
  return String((data as { id: string }).id);
};

const makePdf = async (pages: number) => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i += 1) {
    pdf
      .addPage([612, 792])
      .drawText(`Jobs page ${i + 1}`, { x: 60, y: 700, font, size: 24 });
  }
  return pdf.save();
};

/**
 * Claim ids `document.convert` takes for its attempts (rounds 3 and 4,
 * finding a and F1), as in src/server/jobs/documentConvert.ts. The first 16
 * hex digits are a tag fixed by the job id and the attempt number (version
 * nibble 5); the last 16 are random for every claim (RFC variant), so a job
 * restarted under the same key never repeats a claim id. The dead hook
 * recognises the job's own claims by the tag.
 */
const jobAttemptClaimTag = (jobId: string, attempt: number): string => {
  const hex = createHash("sha256")
    .update(`document.convert:${jobId}:${attempt}`)
    .digest("hex");
  return `${hex.slice(0, 12)}5${hex.slice(13, 16)}`;
};
const claimTagOf = (claimId: string): string =>
  claimId.replace(/-/g, "").toLowerCase().slice(0, 16);
/** A claim id of the shape the product writes: the tag, then a random half. */
const jobAttemptClaimId = (jobId: string, attempt: number): string => {
  const tag = jobAttemptClaimTag(jobId, attempt);
  const random = randomBytes(8);
  random[0] = (random[0] & 0x3f) | 0x80;
  const rest = random.toString("hex");
  return [
    tag.slice(0, 8),
    tag.slice(8, 12),
    tag.slice(12, 16),
    rest.slice(0, 4),
    rest.slice(4, 16),
  ].join("-");
};

type WorkerHandler = (req: Request) => Promise<Response>;
let workerHandler: WorkerHandler | null = null;
let workerEnv: Record<string, string | undefined> = {};

/**
 * Fix round 11: run the real lifecycle-email-worker (a Deno function) under
 * Node against the app under test. Its jobs call goes to the real app; its
 * lifecycle call gets a stub 200, so no lifecycle email is processed.
 */
const callWorkerAgainstApp = async (appUrl: string, secret: string) => {
  if (!workerHandler) {
    (globalThis as unknown as { Deno: unknown }).Deno = {
      serve: (handler: WorkerHandler) => {
        workerHandler = handler;
      },
      env: { get: (key: string) => workerEnv[key] },
    };
    // A computed URL keeps tsc from type-checking the Deno file as Node code.
    await import(
      pathToFileURL(
        path.join(
          process.cwd(),
          "supabase/functions/lifecycle-email-worker/index.ts",
        ),
      ).href
    );
  }
  expect(workerHandler, "the worker registers its handler").toBeTruthy();
  workerEnv = {
    LIFECYCLE_PROCESSOR_SECRET: secret,
    NEXT_PUBLIC_APP_URL: appUrl,
  };
  const lifecycleUrl = `${appUrl.replace(/\/+$/, "")}/api/internal/lifecycle/process`;
  const realFetch = globalThis.fetch;
  let lifecycleCalls = 0;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === lifecycleUrl) {
      lifecycleCalls += 1;
      return Response.json({ ok: true, sent: 0 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const response = await workerHandler!(
      new Request("http://edge.test/functions/v1/lifecycle-email-worker", {
        method: "POST",
        headers: { "x-lifecycle-processor-secret": secret },
      }),
    );
    expect(response.status, "the stub lifecycle answer passes through").toBe(
      200,
    );
    return {
      tick: response.headers.get("x-dockosha-jobs-tick"),
      lifecycleCalls,
    };
  } finally {
    globalThis.fetch = realFetch;
  }
};

test.describe("Ground floor: background jobs and conversion retries @ground-floor", () => {
  let context: BrowserContext;
  let page: Page;
  let workspaceId: string;
  let ownerId: string;
  let authorization = "";

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    context = await browser.newContext();
    page = await context.newPage();
    const workspace = await provisionCoreWorkspace(page);
    workspaceId = workspace.workspaceId;
    ownerId = await getAuthUserIdByEmail(workspace.email);
    for (const secret of processorSecrets()) {
      const res = await page.request.get("/api/internal/jobs/dead?limit=1", {
        headers: { authorization: `Bearer ${secret}` },
      });
      if (res.status() === 200) {
        authorization = `Bearer ${secret}`;
        break;
      }
    }
    expect(authorization, "a processor secret the server accepts").not.toBe("");
  });

  test.afterAll(async () => {
    await context?.close();
  });

  const tick = async (budgetMs: number) => {
    const res = await page.request.post("/api/internal/jobs/process", {
      headers: { authorization },
      data: { wait: true, budgetMs },
    });
    expect(res.status()).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  test("the tick, the dead list and the time controls refuse callers without the right to use them", async ({
    browser,
  }) => {
    const anonymous = await browser.newContext();
    try {
      for (const headers of [
        {} as Record<string, string>,
        { authorization: "Bearer not-the-secret" },
      ]) {
        expect(
          (
            await anonymous.request.get("/api/internal/jobs/dead", { headers })
          ).status(),
        ).toBe(401);
        expect(
          (
            await anonymous.request.post("/api/internal/jobs/process", {
              headers,
              data: {},
            })
          ).status(),
        ).toBe(401);
      }
      // Not staging: the controls are not there, signed in or not.
      expect(
        (await anonymous.request.get("/api/internal/jobs/control")).status(),
      ).toBe(404);
      expect(
        (await page.request.get("/api/internal/jobs/control")).status(),
      ).toBe(404);
      expect(
        (
          await page.request.post("/api/internal/jobs/control", {
            data: {
              action: "set-date",
              date: new Date(Date.now() + 86_400_000).toISOString(),
            },
          })
        ).status(),
      ).toBe(404);
    } finally {
      await anonymous.close();
    }
  });

  test("a job with no handler ends in the dead list with a safe reason and no payload", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no jobs");
    const id = await enqueue({
      type: "e2e.no-handler",
      workspaceId,
      payload: { secret: "must-not-be-listed@example.test" },
      maxAttempts: 1,
    });
    await expect
      .poll(
        async () => {
          await tick(5_000);
          return (await jobRow(id)).status;
        },
        { timeout: 60_000 },
      )
      .toBe("dead");
    const res = await page.request.get(
      "/api/internal/jobs/dead?limit=500&type=e2e.no-handler",
      {
        headers: { authorization },
      },
    );
    expect(res.status()).toBe(200);
    const text = await res.text();
    const { jobs } = JSON.parse(text) as { jobs: Record<string, unknown>[] };
    const listed = jobs.find((job) => Object.values(job).includes(id));
    expect(listed, "the dead job is listed").toBeTruthy();
    console.log(
      `[fact] dead list entry keys: ${Object.keys(listed!).sort().join(", ")}`,
    );
    expect(JSON.stringify(listed)).toContain("handler_missing");
    expect(text).not.toContain("must-not-be-listed@example.test");
    for (const key of ["payload", "actor", "lease_token", "leaseToken"]) {
      expect(Object.keys(listed!), key).not.toContain(key);
    }
    const reason = Object.entries(listed!).find(([key]) => /reason/i.test(key));
    expect(reason?.[1], "a safe reason sentence").toEqual(expect.any(String));
  });

  // Fix round 9, finding 2: the hosted worker never sends `wait`. The route
  // must answer 202 at once and run the due jobs after the response, with no
  // second call and no local ticker (PLAYWRIGHT=true keeps it off). With
  // BACKGROUND_JOBS=off it answers 200 `disabled` and runs nothing.
  test("round 9: the hosted tick, a POST without wait, answers 202 at once and runs the due job after the response", async () => {
    const id = await enqueue({
      type: "e2e.no-handler",
      workspaceId,
      payload: {},
      maxAttempts: 1,
    });
    const started = Date.now();
    const res = await page.request.post("/api/internal/jobs/process", {
      headers: { authorization },
      data: {},
    });
    if (BACKGROUND_JOBS_OFF) {
      expect(res.status()).toBe(200);
      expect(await res.json()).toEqual({ ok: true, disabled: true });
      const waited = await page.request.post("/api/internal/jobs/process", {
        headers: { authorization },
        data: { wait: true, budgetMs: 5_000 },
      });
      expect(await waited.json()).toEqual({ ok: true, disabled: true });
      expect((await jobRow(id)).status, "the switch stops the tick").toBe(
        "queued",
      );
      return;
    }
    expect(res.status()).toBe(202);
    expect(await res.json()).toEqual({ ok: true, accepted: true });
    // Nothing else calls the route: the work ran after the 202.
    await expect
      .poll(async () => (await jobRow(id)).status, {
        timeout: 60_000,
        intervals: [250, 500, 1_000],
      })
      .toBe("dead");
    expect((await jobRow(id)).last_error_code).toBe("handler_missing");
    console.log(
      `[fact] 202 tick: job ${id} dead (handler_missing) ${Date.now() - started} ms after one POST without wait`,
    );
  });

  // Fix round 11: the worker gives "202", "200" or "401" only when it
  // recognises the jobs route's own JSON. This ties the two: the real worker
  // code (run here under Node, with Deno.serve and Deno.env replaced) calls
  // the real route of the app under test, so a change to the route's JSON
  // fails here instead of showing as unexpected-<status> after a deploy.
  // Only the lifecycle call is answered by a stub, so no lifecycle email is
  // processed by this test.
  test("round 11: the worker recognises the jobs route's real answers (202 or 200 with the switch off, and 401)", async () => {
    const appUrl = String(test.info().project.use.baseURL);
    const secret = authorization.replace(/^Bearer /, "");
    const id = await enqueue({
      type: "e2e.no-handler",
      workspaceId,
      payload: {},
      maxAttempts: 1,
    });
    const tick = async (workerSecret: string) => {
      const answer = await callWorkerAgainstApp(appUrl, workerSecret);
      expect(answer.lifecycleCalls, "the lifecycle call stays stubbed").toBe(1);
      return answer.tick;
    };
    expect(
      await tick(secret),
      "the route's own answer to the worker's call",
    ).toBe(BACKGROUND_JOBS_OFF ? "200" : "202");
    if (!BACKGROUND_JOBS_OFF) {
      // The tick the worker sent runs the due job after the 202.
      await expect
        .poll(async () => (await jobRow(id)).status, {
          timeout: 60_000,
          intervals: [250, 500, 1_000],
        })
        .toBe("dead");
    }
    // The worker and the app hold different secrets: the route's 401.
    expect(await tick("e2e-not-the-app-secret")).toBe("401");
    if (BACKGROUND_JOBS_OFF) {
      // Checked after two more full calls to the same app, so work the 200
      // might have scheduled after its response has had that time to run.
      // With the switch on the same job is dead within about a second.
      expect(await tick(secret)).toBe("200");
      const row = await jobRow(id);
      expect(row.status, "the switch stops the tick").toBe("queued");
      expect(row.attempts, "no attempt was claimed").toBe(0);
    }
  });

  test("a conversion retry recovers on the next run, with no second upload", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(180_000);
    // The engine runs in-process here and cannot be made to fail on demand,
    // so the test starts from the state a passing failure leaves behind: the
    // document still waiting on the same upload and a retry job queued. The
    // first run finds the document held by another worker (a passing reason
    // too) and must retry, not fail; the next run converts it.
    const storagePath = `${workspaceId}/ground-floor-jobs/${randomUUID()}.pdf`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      await makePdf(3),
    );
    const { data: document, error } = await db()
      .from("documents")
      .insert({
        workspace_id: workspaceId,
        created_by: ownerId,
        title: `Retry ${randomUUID().slice(0, 8)}.pdf`,
        file_type: "pdf",
        size_bytes: 1024,
        storage_path: storagePath,
        conversion_status: "in_progress",
        conversion_claim_id: randomUUID(),
        updated_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    const { count: before } = await db()
      .from("documents")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", workspaceId);
    const id = await enqueue({
      type: "document.convert",
      workspaceId,
      payload: { documentId: document.id, workspaceId, storagePath },
    });

    await expect
      .poll(
        async () => {
          await tick(30_000);
          return (await jobRow(id)).attempts;
        },
        { timeout: 60_000 },
      )
      .toBeGreaterThan(0);
    const first = await jobRow(id);
    console.log(
      `[fact] first run while the document is held: job ${first.status}, attempts ${first.attempts}, code ${first.last_error_code ?? "none"}`,
    );
    expect(first.status, "a passing reason is retried").toBe("failed");
    expect(first.last_error_code).toBe("document_busy");

    // What the runner writes after a transient engine failure.
    const { error: releaseError } = await db()
      .from("documents")
      .update({ conversion_status: "pending", conversion_claim_id: null })
      .eq("id", document.id);
    if (releaseError) throw new Error(releaseError.message);
    const { error: dueError } = await db().rpc(
      "run_background_job_now" as never,
      { p_job_id: id } as never,
    );
    if (dueError) throw new Error(dueError.message);
    await expect
      .poll(
        async () => {
          await tick(30_000);
          return (await jobRow(id)).status;
        },
        { timeout: 120_000 },
      )
      .toBe("succeeded");
    const done = await jobRow(id);
    const { data: after } = await db()
      .from("documents")
      .select("conversion_status, storage_path")
      .eq("id", document.id)
      .single();
    const { count: afterCount } = await db()
      .from("documents")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", workspaceId);
    console.log(
      `[fact] recovered: job ${done.status} after ${done.attempts} attempts; document ${after?.conversion_status}`,
    );
    expect(done.attempts).toBeGreaterThan(1);
    expect(after?.conversion_status).toBe("completed");
    expect(after?.storage_path, "the same upload").toBe(storagePath);
    expect(afterCount, "no second document").toBe(before);
  });

  test("a file that cannot be converted stops, shows its safe reason on both document screens and is in the dead list", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(180_000);
    // A broken PDF is still shown as the original file (completed with a
    // reason), so the persistent failure uses an Office file.
    const storagePath = `${workspaceId}/ground-floor-jobs/${randomUUID()}.docx`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      new TextEncoder().encode("this is not a Word file at all"),
    );
    const title = `Broken ${randomUUID().slice(0, 8)}.docx`;
    const { data: document, error } = await db()
      .from("documents")
      .insert({
        workspace_id: workspaceId,
        created_by: ownerId,
        title,
        file_type: "docx",
        size_bytes: 30,
        storage_path: storagePath,
        conversion_status: "pending",
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    const id = await enqueue({
      type: "document.convert",
      workspaceId,
      payload: { documentId: document.id, workspaceId, storagePath },
    });
    await expect
      .poll(
        async () => {
          await tick(30_000);
          return (await jobRow(id)).status;
        },
        { timeout: 120_000 },
      )
      .not.toMatch(/^(queued|running)$/);
    const job = await jobRow(id);
    const { data: failed } = await db()
      .from("documents")
      .select("conversion_status, conversion_fallback_reason")
      .eq("id", document.id)
      .single();
    console.log(
      `[fact] unconvertible file: job ${job.status} (${job.last_error_code}), attempts ${job.attempts}; document ${failed?.conversion_status} (${failed?.conversion_fallback_reason})`,
    );
    expect(failed?.conversion_status).toBe("failed");
    expect(job.status, "a persistent failure is not retried").toBe("dead");
    expect(job.attempts).toBe(1);

    const res = await page.request.get(
      "/api/internal/jobs/dead?limit=500&type=document.convert",
      { headers: { authorization } },
    );
    expect(res.status()).toBe(200);
    const text = await res.text();
    const listed = (
      JSON.parse(text) as { jobs: Record<string, unknown>[] }
    ).jobs.find((entry) => entry.id === id);
    expect(listed, "the failed conversion is in the dead list").toBeTruthy();
    expect(listed!.safeReason).toEqual(expect.any(String));
    expect(Object.keys(listed!)).not.toContain("payload");
    expect(JSON.stringify(listed)).not.toContain(storagePath);

    const reasons = [true, false].map(
      (workspaceIsFree) =>
        describeConversionFailure({
          code: failed?.conversion_fallback_reason ?? null,
          fileExtension: "docx",
          workspaceIsFree,
        }).reason,
    );
    const reasonText = new RegExp(
      reasons.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    );
    await page.goto(`/documents/view/${document.id}`);
    await expect(page.getByText(reasonText).first()).toBeVisible({
      timeout: 30_000,
    });
    await page.goto("/documents");
    // The list has a desktop and a phone layout; one of them is shown.
    await expect(
      page.getByText(title).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(reasonText).first()).toBeAttached();
    await expect(
      page.getByText("Preview failed").filter({ visible: true }).first(),
    ).toBeVisible();
  });
  test("a conversion whose worker keeps stopping ends failed with a safe reason, not converting forever", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(120_000);
    // A worker that stops mid-step (a function timeout, a crash) leaves its
    // lease to run out. After the last allowed attempt the job goes dead
    // as lease_expired; the document must then show a safe reason too.
    const storagePath = `${workspaceId}/ground-floor-jobs/${randomUUID()}.pdf`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      await makePdf(1),
    );
    const { data: document, error } = await db()
      .from("documents")
      .insert({
        workspace_id: workspaceId,
        created_by: ownerId,
        title: `Stopped ${randomUUID().slice(0, 8)}.pdf`,
        file_type: "pdf",
        size_bytes: 1024,
        storage_path: storagePath,
        conversion_status: "pending",
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    const id = await enqueue({
      type: "document.convert",
      workspaceId,
      payload: { documentId: document.id, workspaceId, storagePath },
      maxAttempts: 2,
    });
    // The last allowed attempt was claimed and its worker stopped.
    const { error: stopError } = await db()
      .from("background_jobs" as never)
      .update({
        status: "running",
        attempts: 2,
        lease_token: randomUUID(),
        lease_until: new Date(Date.now() - 60_000).toISOString(),
      } as never)
      .eq("id", id);
    if (stopError) throw new Error(stopError.message);
    await expect
      .poll(
        async () => {
          await tick(5_000);
          return (await jobRow(id)).status;
        },
        { timeout: 60_000 },
      )
      .toBe("dead");
    const job = await jobRow(id);
    const { data: after } = await db()
      .from("documents")
      .select("conversion_status, conversion_fallback_reason")
      .eq("id", document.id)
      .single();
    console.log(
      `[fact] worker kept stopping: job ${job.status} (${job.last_error_code}); document ${after?.conversion_status} (${after?.conversion_fallback_reason ?? "no reason"})`,
    );
    expect(after?.conversion_status, "no longer shown as converting").toBe(
      "failed",
    );
    expect(after?.conversion_fallback_reason).toEqual(expect.any(String));
  });

  test("a conversion whose last workers stopped is settled when the job dies, before the document lease runs out (round 3 a)", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(120_000);
    // The owner's reproduction (DK-70 round 3, finding a): two stopped final
    // attempts with expired job leases. When the job died, the document
    // claim was 209.469 s old, under the 210 s processing lease, and on
    // 5eee59c it stayed "converting" through later ticks and reloads. The
    // 211 s control was cleared and marked failed. A claim this job took
    // itself is now settled whatever its age. Here the job's own claims are
    // 205 s old, which leaves the tick 5 s before the 210 s rule could be
    // what settles them; a live claim of another worker at the same age is
    // the proof that it is not, and must be left to that worker.
    const OWN_AGE_MS = 205_000;
    const STALE_AGE_MS = 211_000;
    type Case = {
      name: string;
      claim: (jobId: string) => string;
      ageMs: number;
      expected: "failed" | "in_progress";
    };
    const cases: Case[] = [
      {
        name: "own claim, last attempt",
        claim: (jobId) => jobAttemptClaimId(jobId, 2),
        ageMs: OWN_AGE_MS,
        expected: "failed",
      },
      {
        name: "own claim, earlier attempt",
        claim: (jobId) => jobAttemptClaimId(jobId, 1),
        ageMs: OWN_AGE_MS,
        expected: "failed",
      },
      {
        name: "another worker's claim, 211 s (control)",
        claim: () => randomUUID(),
        ageMs: STALE_AGE_MS,
        expected: "failed",
      },
      {
        name: "another worker's live claim, same age as own",
        claim: () => randomUUID(),
        ageMs: OWN_AGE_MS,
        expected: "in_progress",
      },
      {
        name: "another job's live claim (same shape, its own tag), same age",
        claim: () => jobAttemptClaimId(randomUUID(), 2),
        ageMs: OWN_AGE_MS,
        expected: "in_progress",
      },
    ];
    const prepared: { name: string; jobId: string; documentId: string }[] = [];
    for (const entry of cases) {
      const storagePath = `${workspaceId}/ground-floor-jobs/${randomUUID()}.pdf`;
      await putTestObject(
        { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
        await makePdf(1),
      );
      const { data: document, error } = await db()
        .from("documents")
        .insert({
          workspace_id: workspaceId,
          created_by: ownerId,
          title: `Stopped claim ${randomUUID().slice(0, 8)}.pdf`,
          file_type: "pdf",
          size_bytes: 1024,
          storage_path: storagePath,
          conversion_status: "pending",
        })
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      const jobId = await enqueue({
        type: "document.convert",
        workspaceId,
        payload: { documentId: document.id, workspaceId, storagePath },
        maxAttempts: 2,
      });
      prepared.push({ name: entry.name, jobId, documentId: document.id });
    }
    // Both allowed attempts ran and their workers stopped: the job lease ran
    // out, and the document is still held by the claim of the case.
    const now = Date.now();
    for (const [index, entry] of cases.entries()) {
      const { jobId, documentId } = prepared[index];
      const { error: docError } = await db()
        .from("documents")
        .update({
          conversion_status: "in_progress",
          conversion_claim_id: entry.claim(jobId),
          updated_at: new Date(now - entry.ageMs).toISOString(),
        })
        .eq("id", documentId);
      if (docError) throw new Error(docError.message);
      const { error: jobError } = await db()
        .from("background_jobs" as never)
        .update({
          status: "running",
          attempts: 2,
          lease_token: randomUUID(),
          lease_until: new Date(now - 60_000).toISOString(),
        } as never)
        .eq("id", jobId);
      if (jobError) throw new Error(jobError.message);
    }
    await expect
      .poll(
        async () => {
          await tick(5_000);
          const rows = await Promise.all(
            prepared.map(({ jobId }) => jobRow(jobId)),
          );
          return rows.every((row) => row.status === "dead");
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    const outcome: Record<string, string> = {};
    for (const { name, jobId, documentId } of prepared) {
      const job = await jobRow(jobId);
      const { data: after } = await db()
        .from("documents")
        .select("conversion_status, conversion_fallback_reason")
        .eq("id", documentId)
        .single();
      outcome[name] =
        `job ${job.status} (${job.last_error_code}); document ${after?.conversion_status} (${after?.conversion_fallback_reason ?? "no reason"})`;
    }
    console.log(`[fact] round 3 a: ${JSON.stringify(outcome)}`);
    for (const [index, entry] of cases.entries()) {
      const { data: after } = await db()
        .from("documents")
        .select("conversion_status, conversion_fallback_reason")
        .eq("id", prepared[index].documentId)
        .single();
      expect(after?.conversion_status, entry.name).toBe(entry.expected);
      if (entry.expected === "failed") {
        expect(after?.conversion_fallback_reason, entry.name).toEqual(
          expect.any(String),
        );
      }
    }
  });

  test("a conversion retry restarted under the same key, after the job converted the file before, converts again (round 3 a, round 4 F1)", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(180_000);
    // Claim ids are fixed by the job id and the attempt number since round 3.
    // A finished retry job is restarted under the same key when the same
    // version fails again for a passing reason (for example after the public
    // file route re-converts a document whose converted PDF is missing). The
    // restarted attempt 1 takes the same claim id as the earlier attempt 1,
    // whose converted PDF is already registered under that id. The restart
    // must still convert the file, not end dead with the document failed.
    const storagePath = `${workspaceId}/ground-floor-jobs/${randomUUID()}.pptx`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      readFileSync("tests/fixtures/sprint-2-engine/chart-pptx-office-col.pptx"),
    );
    const { data: document, error } = await db()
      .from("documents")
      .insert({
        workspace_id: workspaceId,
        created_by: ownerId,
        title: `Restarted ${randomUUID().slice(0, 8)}.pptx`,
        file_type: "pptx",
        size_bytes: 1024,
        storage_path: storagePath,
        conversion_status: "pending",
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    const key = `ground-floor-jobs:restart:${randomUUID()}`;
    const enqueueWithKey = async (restartFinished: boolean) => {
      const { data, error: enqueueError } = await db().rpc(
        "enqueue_background_job" as never,
        {
          p_type: "document.convert",
          p_workspace_id: workspaceId,
          p_payload: { documentId: document.id, workspaceId, storagePath },
          p_actor: { type: "system", ref: "e2e" },
          p_idempotency_key: key,
          p_max_attempts: null,
          p_restart_finished: restartFinished,
        } as never,
      );
      if (enqueueError) throw new Error(enqueueError.message);
      return data as unknown as { id: string; restarted: boolean };
    };
    const runUntilFinished = async (id: string) => {
      await expect
        .poll(
          async () => {
            await tick(30_000);
            const row = await jobRow(id);
            if (row.status === "failed") {
              // A passing failure waits for its back-off; run it now.
              await db().rpc(
                "run_background_job_now" as never,
                { p_job_id: id } as never,
              );
            }
            return row.status;
          },
          { timeout: 120_000 },
        )
        .toMatch(/^(succeeded|dead)$/);
      return jobRow(id);
    };
    const documentState = async () =>
      (
        await db()
          .from("documents")
          .select("conversion_status, converted_storage_path")
          .eq("id", document.id)
          .single()
      ).data;

    const candidates = async () =>
      (
        await db()
          .from("document_artifact_candidates" as never)
          .select("producer_token, phase, storage_path")
          .eq("document_id", document.id)
          .order("registered_at")
      ).data as unknown as {
        producer_token: string;
        phase: string;
        storage_path: string;
      }[];
    const sha = (bytes: Uint8Array) =>
      createHash("sha256").update(bytes).digest("hex");

    const first = await enqueueWithKey(false);
    const firstRun = await runUntilFinished(first.id);
    const converted = await documentState();
    expect(firstRun.status).toBe("succeeded");
    expect(converted?.conversion_status).toBe("completed");
    const firstPath = converted!.converted_storage_path!;
    const firstClaim = firstPath
      .split("/")
      .pop()!
      .replace(/\.pdf$/, "");
    expect(
      claimTagOf(firstClaim),
      "the first run's PDF is named by a claim of attempt 1",
    ).toBe(jobAttemptClaimTag(first.id, 1));
    const firstObject = {
      logicalBucket: CONVERTED_STORAGE_BUCKET_NAME,
      path: firstPath,
    } as const;
    const firstHash = sha(await readTestObject(firstObject));

    // The same version fails again for a passing reason: the runner leaves
    // the document pending and the finished job is restarted.
    const { error: releaseError } = await db()
      .from("documents")
      .update({ conversion_status: "pending", conversion_claim_id: null })
      .eq("id", document.id);
    if (releaseError) throw new Error(releaseError.message);
    const again = await enqueueWithKey(true);
    expect(again.id, "the same job").toBe(first.id);
    expect(again.restarted).toBe(true);
    const secondRun = await runUntilFinished(again.id);
    const after = await documentState();
    console.log(
      `[fact] round 3 a, restarted under the same key: job ${secondRun.status} after ${secondRun.attempts} attempts (${secondRun.last_error_code ?? "no error"}); document ${after?.conversion_status}`,
    );
    expect(secondRun.status).toBe("succeeded");
    expect(after?.conversion_status).toBe("completed");

    // The restarted run's PDF has its own object and registration; the
    // first run's PDF is still there, unchanged.
    const secondPath = after!.converted_storage_path!;
    const secondClaim = secondPath
      .split("/")
      .pop()!
      .replace(/\.pdf$/, "");
    const registered = await candidates();
    const firstHashAfter = sha(await readTestObject(firstObject));
    const secondHash = sha(
      await readTestObject({
        logicalBucket: CONVERTED_STORAGE_BUCKET_NAME,
        path: secondPath,
      }),
    );
    console.log(
      `[fact] round 4 F1: first PDF ${firstClaim}, second PDF ${secondClaim}; registrations ${JSON.stringify(registered.map((c) => `${c.producer_token} ${c.phase}`))}; first PDF unchanged ${firstHashAfter === firstHash}`,
    );
    expect(secondPath, "a new object").not.toBe(firstPath);
    expect(claimTagOf(secondClaim), "a claim of attempt 1 again").toBe(
      jobAttemptClaimTag(first.id, 1),
    );
    expect(registered.map((c) => c.producer_token)).toEqual([
      firstClaim,
      secondClaim,
    ]);
    expect(registered.map((c) => c.storage_path)).toEqual([
      firstPath,
      secondPath,
    ]);
    expect(firstHashAfter, "the first run's PDF is not overwritten").toBe(
      firstHash,
    );
    expect(secondHash).toEqual(expect.any(String));
  });
  type ConversionState = {
    storage_path: string;
    conversion_status: string;
    conversion_claim_id: string | null;
    conversion_fallback_reason: string | null;
    converted_storage_path: string | null;
  };
  const conversionState = async (documentId: string) =>
    (
      await db()
        .from("documents")
        .select(
          "storage_path, conversion_status, conversion_claim_id, conversion_fallback_reason, converted_storage_path",
        )
        .eq("id", documentId)
        .single()
    ).data as ConversionState;

  /** One tick at a time until the job has run one more attempt and settled. */
  const runOneAttempt = async (jobId: string, attemptsBefore: number) => {
    await expect
      .poll(
        async () => {
          await tick(30_000);
          const row = await jobRow(jobId);
          return (
            row.attempts > attemptsBefore &&
            !/^(queued|running)$/.test(row.status)
          );
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    return jobRow(jobId);
  };

  const brokenDocxJob = async (label: string, maxAttempts?: number) => {
    const storagePath = `${workspaceId}/ground-floor-jobs/${randomUUID()}.docx`;
    await putTestObject(
      { logicalBucket: STORAGE_BUCKET_NAME, path: storagePath },
      new TextEncoder().encode("this is not a Word file at all"),
    );
    const { data: document, error } = await db()
      .from("documents")
      .insert({
        workspace_id: workspaceId,
        created_by: ownerId,
        title: `${label} ${randomUUID().slice(0, 8)}.docx`,
        file_type: "docx",
        size_bytes: 30,
        storage_path: storagePath,
        conversion_status: "pending",
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    const jobId = await enqueue({
      type: "document.convert",
      workspaceId,
      payload: { documentId: document.id, workspaceId, storagePath },
      maxAttempts,
    });
    return { documentId: document.id as string, jobId };
  };

  test("a conversion whose failure record also fails releases its own claim and retries at once, then ends failed (round 5 e)", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(300_000);
    // Owner's round 5 decision (e): the write that records a conversion's
    // final failure fails too. On fe43d0c the document stayed "converting"
    // under the attempt's claim until the 210 s processing lease ran out.
    // Now the job hands its own claim back and retries at once; after the
    // last attempt the dead hook records the failure. The fault fails that
    // one write once (a trigger on `documents`, local database only).
    await withFailedFailureRecordWrite(async (fault) => {
      // A: default attempts. Attempt 1's failure record fails.
      const startedAt = Date.now();
      const a = await brokenDocxJob("Failure record A");
      const keyA = fault.arm(a.documentId);
      const firstA = await runOneAttempt(a.jobId, 0);
      const afterFirstA = await conversionState(a.documentId);
      console.log(
        `[fact] (e) A after attempt 1, its failure record failed (${fault.fired(keyA)}): job ${firstA.status} (${firstA.last_error_code}), attempts ${firstA.attempts}; document ${afterFirstA.conversion_status}, claim ${afterFirstA.conversion_claim_id ?? "none"}, ${Math.round((Date.now() - startedAt) / 1000)} s`,
      );
      expect(fault.fired(keyA), "the failure record write failed").toBe(true);
      expect(firstA.status, "the job waits to retry").toBe("failed");
      expect(firstA.attempts).toBe(1);
      expect(firstA.last_error_code).not.toBe("document_busy");
      expect(
        afterFirstA.conversion_status,
        "the job released its own claim",
      ).toBe("pending");
      expect(afterFirstA.conversion_claim_id).toBeNull();

      const { error: dueError } = await db().rpc(
        "run_background_job_now" as never,
        { p_job_id: a.jobId } as never,
      );
      if (dueError) throw new Error(dueError.message);
      const secondA = await runOneAttempt(a.jobId, 1);
      const finalA = await conversionState(a.documentId);
      const elapsedA = Math.round((Date.now() - startedAt) / 1000);
      console.log(
        `[fact] (e) A after attempt 2: job ${secondA.status} (${secondA.last_error_code}), attempts ${secondA.attempts}; document ${finalA.conversion_status} (${finalA.conversion_fallback_reason}), ${elapsedA} s after the start`,
      );
      expect(
        secondA.status,
        "attempt 2 converts again and fails for good",
      ).toBe("dead");
      expect(secondA.attempts).toBe(2);
      expect(secondA.last_error_code, "not held by a claim").not.toBe(
        "document_busy",
      );
      expect(finalA.conversion_status).toBe("failed");
      expect(finalA.conversion_fallback_reason).toEqual(expect.any(String));
      expect(finalA.conversion_claim_id).toBeNull();
      expect(elapsedA, "no 210 s wait").toBeLessThan(210);

      // B: one attempt allowed. Its failure record fails; the dead hook
      // records the failure right away.
      const startedB = Date.now();
      const b = await brokenDocxJob("Failure record B", 1);
      const keyB = fault.arm(b.documentId);
      const onlyB = await runOneAttempt(b.jobId, 0);
      const finalB = await conversionState(b.documentId);
      const elapsedB = Math.round((Date.now() - startedB) / 1000);
      console.log(
        `[fact] (e) B, one attempt, failure record failed (${fault.fired(keyB)}): job ${onlyB.status} (${onlyB.last_error_code}); document ${finalB.conversion_status} (${finalB.conversion_fallback_reason}), claim ${finalB.conversion_claim_id ?? "none"}, ${elapsedB} s`,
      );
      expect(fault.fired(keyB)).toBe(true);
      expect(onlyB.status).toBe("dead");
      expect(onlyB.attempts).toBe(1);
      expect(finalB.conversion_status, "not converting until 210 s").toBe(
        "failed",
      );
      expect(finalB.conversion_fallback_reason).toEqual(expect.any(String));
      expect(finalB.conversion_claim_id).toBeNull();
      expect(elapsedB).toBeLessThan(210);

      // Control: the same file with the trigger installed but not armed
      // fails for good in one attempt, as before.
      const c = await brokenDocxJob("Failure record control");
      const onlyC = await runOneAttempt(c.jobId, 0);
      const finalC = await conversionState(c.documentId);
      console.log(
        `[fact] (e) control, no fault: job ${onlyC.status} (${onlyC.last_error_code}), attempts ${onlyC.attempts}; document ${finalC.conversion_status} (${finalC.conversion_fallback_reason})`,
      );
      expect(onlyC.status).toBe("dead");
      expect(onlyC.attempts).toBe(1);
      expect(finalC.conversion_status).toBe("failed");
    });
  });

  test("a new version uploaded while an earlier version's retry runs gets its own claim; the old job does not mark it (round 5 f)", async () => {
    test.skip(BACKGROUND_JOBS_OFF, "BACKGROUND_JOBS=off runs no retries");
    test.setTimeout(300_000);
    // Owner's round 5 decision (f). The retry job of version A starts its
    // attempt; before the runner reads the document, version B replaces A
    // (what finishing an upload writes). On fe43d0c the runner gave B the
    // job's claim id and the job's failure handling. Now B gets a fresh
    // random claim and is converted as its own version; the old job ends as
    // superseded and leaves B alone. The runner's document read is held for
    // 4 s (a PostgREST pre-request hook, local only) while the test writes
    // version B through psql.
    const pptx = readFileSync(
      "tests/fixtures/sprint-2-engine/chart-pptx-office-col.pptx",
    );
    const sha = (bytes: Uint8Array) =>
      createHash("sha256").update(bytes).digest("hex");
    const putVersion = async () => {
      const path = `${workspaceId}/ground-floor-jobs/${randomUUID()}.pptx`;
      await putTestObject({ logicalBucket: STORAGE_BUCKET_NAME, path }, pptx);
      return path;
    };
    const insertPptx = async (storagePath: string, label: string) => {
      const { data, error } = await db()
        .from("documents")
        .insert({
          workspace_id: workspaceId,
          created_by: ownerId,
          title: `${label} ${randomUUID().slice(0, 8)}.pptx`,
          file_type: "pptx",
          size_bytes: pptx.byteLength,
          storage_path: storagePath,
          conversion_status: "pending",
        })
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      return data.id as string;
    };
    const claimOf = (convertedPath: string) =>
      convertedPath
        .split("/")
        .pop()!
        .replace(/\.pdf$/, "");
    const longTick = async () => {
      const res = await page.request.post("/api/internal/jobs/process", {
        headers: { authorization },
        data: { wait: true, budgetMs: 60_000 },
        timeout: 150_000,
      });
      expect(res.status()).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    // Control: no new version. The attempt converts A under the job's claim.
    const controlPath = await putVersion();
    const controlId = await insertPptx(controlPath, "Version control");
    const controlJob = await enqueue({
      type: "document.convert",
      workspaceId,
      payload: { documentId: controlId, workspaceId, storagePath: controlPath },
    });
    await longTick();
    const controlRun = await jobRow(controlJob);
    const control = await conversionState(controlId);
    console.log(
      `[fact] (f) control: job ${controlRun.status}, attempts ${controlRun.attempts}; document ${control.conversion_status}, PDF claim tag ${control.converted_storage_path ? claimTagOf(claimOf(control.converted_storage_path)) : "none"} (job tag ${jobAttemptClaimTag(controlJob, 1)})`,
    );
    expect(controlRun.status).toBe("succeeded");
    expect(control.conversion_status).toBe("completed");
    expect(claimTagOf(claimOf(control.converted_storage_path!))).toBe(
      jobAttemptClaimTag(controlJob, 1),
    );

    // The race.
    const pathA = await putVersion();
    const pathB = await putVersion();
    const hashA = sha(
      await readTestObject({ logicalBucket: STORAGE_BUCKET_NAME, path: pathA }),
    );
    const documentId = await insertPptx(pathA, "Version race");
    const jobA = await enqueue({
      type: "document.convert",
      workspaceId,
      payload: { documentId, workspaceId, storagePath: pathA },
    });
    let sleptForRunnerRead = false;
    await withSlowSecondRead("/documents", 4, async (fault) => {
      const keys = fault.arm();
      const ticking = longTick();
      await expect
        .poll(() => fault.sleeping(), { timeout: 30_000, intervals: [100] })
        .toBe(true);
      sleptForRunnerRead = fault.fired(keys.first) && fault.fired(keys.second);
      // Version B replaces A, as finishing an upload writes it.
      localSql(`update public.documents set storage_path = '${pathB}',
        conversion_status = 'pending', conversion_claim_id = null,
        conversion_fallback_reason = null, converted_storage_path = null,
        updated_at = now() where id = '${documentId}';`);
      await ticking;
    });
    const runA = await jobRow(jobA);
    const state = await conversionState(documentId);
    const registered = (
      await db()
        .from("document_artifact_candidates" as never)
        .select("producer_token, storage_path")
        .eq("document_id", documentId)
    ).data as unknown as { producer_token: string; storage_path: string }[];
    const claimB = state.converted_storage_path
      ? claimOf(state.converted_storage_path)
      : null;
    const hashAAfter = sha(
      await readTestObject({ logicalBucket: STORAGE_BUCKET_NAME, path: pathA }),
    );
    console.log(
      `[fact] (f) race (second read held ${sleptForRunnerRead}): old job ${runA.status} (${runA.last_error_code ?? "no error"}), attempts ${runA.attempts}; document version ${state.storage_path === pathB ? "B" : "A"}, ${state.conversion_status}, reason ${state.conversion_fallback_reason ?? "none"}; B's PDF claim tag ${claimB ? claimTagOf(claimB) : "none"} (old job's tags ${[1, 2, 3].map((n) => jobAttemptClaimTag(jobA, n)).join(", ")}); registrations ${registered.length}; A's file unchanged ${hashAAfter === hashA}`,
    );
    expect(sleptForRunnerRead, "the runner's read was held").toBe(true);
    expect(state.storage_path).toBe(pathB);
    expect(state.conversion_status, "B is converted as its own version").toBe(
      "completed",
    );
    expect(
      state.conversion_fallback_reason,
      "not failed, not retry pending",
    ).toBeNull();
    expect(claimB, "B has a converted PDF").not.toBeNull();
    for (const attempt of [1, 2, 3]) {
      expect(claimTagOf(claimB!), "B's claim is not the old job's").not.toBe(
        jobAttemptClaimTag(jobA, attempt),
      );
    }
    expect(runA.status, "the old job ends as superseded").toBe("succeeded");
    expect(registered.map((c) => c.producer_token)).toEqual([claimB]);
    expect(hashAAfter, "version A's file is not overwritten").toBe(hashA);
  });
});
