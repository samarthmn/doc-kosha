/// <reference path="../deno.d.ts" />

const json = (body: Record<string, unknown>, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const normalizeUrl = (value: string): string => value.replace(/\/+$/, "");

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
    return json({ error: "NEXT_PUBLIC_APP_URL is not configured" }, 500);
  }

  const processorUrl = `${normalizeUrl(appUrl)}/api/internal/lifecycle/process`;
  // The same tick also drives background jobs (conversion retries, large
  // room ZIPs). The app answers 202 at once and works after the response, so
  // this call never holds the worker; its outcome never changes the
  // lifecycle answer below.
  const jobsUrl = `${normalizeUrl(appUrl)}/api/internal/jobs/process`;
  // What the jobs call got: the app's HTTP status ("202" when the tick was
  // accepted, "200" when BACKGROUND_JOBS is off) or "error" when the call
  // failed. Returned in the x-dockosha-jobs-tick header, so one manual call
  // of this function shows whether the deployed version drives the jobs and
  // whether the app accepted the tick.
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

  const body = await upstreamResponse.text();
  await jobsTick;
  return new Response(body, {
    status: upstreamResponse.status,
    headers: {
      "Content-Type":
        upstreamResponse.headers.get("content-type") ?? "application/json",
      "x-dockosha-jobs-tick": jobsTickStatus,
    },
  });
});
