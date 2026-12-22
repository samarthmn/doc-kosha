/// <reference path="../deno.d.ts" />

const json = (
  body: Record<string, unknown>,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const normalizeUrl = (value: string): string => value.replace(/\/+$/, "");

// Every answer after the secret check carries x-dockosha-jobs-tick, so a
// missing header means one thing only: the deployed worker predates the jobs
// tick. Values: the jobs route's HTTP status ("202" accepted, "200" with
// BACKGROUND_JOBS off, "401", "404", ...), "error" when the jobs call could
// not reach the app, or "no-app-url" when the NEXT_PUBLIC_APP_URL secret is
// not set (no call is made).
const JOBS_TICK_HEADER = "x-dockosha-jobs-tick";

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const workerSecret = Deno.env.get("LIFECYCLE_PROCESSOR_SECRET")?.trim();
  const providedSecret = req.headers
    .get("x-lifecycle-processor-secret")
    ?.trim();
  const appUrl = Deno.env.get("NEXT_PUBLIC_APP_URL")?.trim();

  if (!workerSecret || providedSecret !== workerSecret) {
    return json({ error: "Unauthorized" }, 401);
  }

  if (!appUrl) {
    return json({ error: "NEXT_PUBLIC_APP_URL is not configured" }, 500, {
      [JOBS_TICK_HEADER]: "no-app-url",
    });
  }

  const processorUrl = `${normalizeUrl(appUrl)}/api/internal/lifecycle/process`;
  // The same tick also drives background jobs (conversion retries, large
  // room ZIPs). The app answers 202 at once and works after the response, so
  // this call never holds the worker; its outcome never changes the
  // lifecycle answer below.
  const jobsUrl = `${normalizeUrl(appUrl)}/api/internal/jobs/process`;
  // What the jobs call got: the app's HTTP status ("202" when the tick was
  // accepted, "200" when BACKGROUND_JOBS is off) or "error" when the call
  // failed. Returned in JOBS_TICK_HEADER, so one manual call of this function
  // shows whether the deployed version drives the jobs and whether the app
  // accepted the tick.
  let jobsTickStatus = "error";
  const jobsTick = fetch(jobsUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${workerSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  })
    .then(async (response) => {
      jobsTickStatus = String(response.status);
      await response.body?.cancel();
      if (!response.ok) {
        console.error("[lifecycle-email-worker] jobs tick failed", {
          status: response.status,
        });
      }
    })
    .catch((error: unknown) => {
      console.error("[lifecycle-email-worker] jobs tick failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });

  // A lifecycle call that cannot reach the app (wrong host, refused
  // connection, a redirect to an unreachable host) throws. It is caught so
  // the answer still carries the jobs header; the 502 keeps the failure in
  // the cron run's record.
  let upstreamStatus: number;
  let upstreamType: string;
  let body: string;
  try {
    const upstreamResponse = await fetch(processorUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        limit: 25,
        includeBackfills: true,
        includeInactiveSweep: true,
      }),
    });
    upstreamStatus = upstreamResponse.status;
    upstreamType =
      upstreamResponse.headers.get("content-type") ?? "application/json";
    body = await upstreamResponse.text();
  } catch (error: unknown) {
    console.error("[lifecycle-email-worker] lifecycle call failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    upstreamStatus = 502;
    upstreamType = "application/json";
    body = JSON.stringify({ error: "Could not reach the lifecycle processor" });
  }

  await jobsTick;
  return new Response(body, {
    status: upstreamStatus,
    headers: {
      "Content-Type": upstreamType,
      [JOBS_TICK_HEADER]: jobsTickStatus,
    },
  });
});
