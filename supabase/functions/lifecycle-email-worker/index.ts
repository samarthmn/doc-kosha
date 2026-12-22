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
// tick. The value names what answered the jobs call, not only its status:
//
// - "202", "200", "401": the jobs route's own answer (accepted; switched off
//   by BACKGROUND_JOBS; refused the secret), recognised by its status and its
//   JSON body, with no redirect on the way.
// - "redirected-<status>": the call was redirected (to a sign-in page, another
//   host, https or www) and <status> is what the final address answered.
// - "unexpected-<status>": an answer that is not one of the jobs route's,
//   for example a 404 page, a proxy error or a protection wall.
// - "error": the call threw (unreachable, refused, bad address) or its answer
//   could not be read.
// - "no-app-url": the NEXT_PUBLIC_APP_URL secret is not set; no call is made.
const JOBS_TICK_HEADER = "x-dockosha-jobs-tick";

// Statuses whose answer must have no body; new Response("", ...) throws on
// them, so they are passed on with a null body.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

// The jobs route's answers to the worker's call (POST {} with the bearer
// secret), from src/app/api/internal/jobs/process/route.ts.
const isJobsRouteAnswer = (status: number, text: string): boolean => {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (!body || typeof body !== "object") return false;
  const fields = body as Record<string, unknown>;
  if (status === 202) return fields.ok === true && fields.accepted === true;
  if (status === 200) return fields.ok === true && fields.disabled === true;
  if (status === 401) return fields.error === "Unauthorized";
  return false;
};

const jobsTickValue = (response: Response, text: string): string => {
  if (response.redirected) return `redirected-${response.status}`;
  if (isJobsRouteAnswer(response.status, text)) return String(response.status);
  return `unexpected-${response.status}`;
};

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
  // What answered the jobs call (see JOBS_TICK_HEADER above). Redirects are
  // followed as before, so a working address that redirects keeps working;
  // the value says that it redirected.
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
      const text = await response.text();
      jobsTickStatus = jobsTickValue(response, text);
      if (jobsTickStatus !== "202") {
        console.error("[lifecycle-email-worker] jobs tick not accepted", {
          tick: jobsTickStatus,
          redirected: response.redirected,
        });
      }
    })
    .catch((error: unknown) => {
      jobsTickStatus = "error";
      console.error("[lifecycle-email-worker] jobs tick failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });

  try {
    // A lifecycle call that cannot reach the app (wrong host, refused
    // connection, a redirect to an unreachable host) throws. It is caught so
    // the answer still carries the jobs header; the 502 keeps the failure in
    // the cron run's record.
    let upstreamStatus: number;
    let upstreamType: string;
    let body: string | null;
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
      body = JSON.stringify({
        error: "Could not reach the lifecycle processor",
      });
    }

    await jobsTick;
    // The lifecycle answer passes through. A status that allows no body
    // (204, 205, 304) passes through with none.
    if (NULL_BODY_STATUSES.has(upstreamStatus)) body = null;
    return new Response(body, {
      status: upstreamStatus,
      headers: {
        "Content-Type": upstreamType,
        [JOBS_TICK_HEADER]: jobsTickStatus,
      },
    });
  } catch (error: unknown) {
    // Anything else that fails while building the answer still answers with
    // the header, so a missing header keeps meaning an older worker.
    console.error("[lifecycle-email-worker] worker failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    await jobsTick;
    return json({ error: "Worker failed" }, 500, {
      [JOBS_TICK_HEADER]: jobsTickStatus,
    });
  }
});
