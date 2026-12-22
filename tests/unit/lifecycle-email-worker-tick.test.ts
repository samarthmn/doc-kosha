import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Sprint 3 (DK-70), fix round 9, finding 2: the `lifecycle-email-worker`
// edge function, which the minute cron job calls, also ticks the background
// jobs (POST /api/internal/jobs/process, no `wait`) and reports what the app
// answered in `x-dockosha-jobs-tick`. The function runs under Deno; here it
// runs under Node with `Deno.serve`, `Deno.env` and `fetch` replaced, so each
// header value of the owner script's table is produced by the real code.

const SECRET = "local-test-processor-secret";
const APP_URL = "http://app.test:3000";
const LIFECYCLE_URL = `${APP_URL}/api/internal/lifecycle/process`;
const JOBS_URL = `${APP_URL}/api/internal/jobs/process`;

type Handler = (req: Request) => Promise<Response>;
type Call = {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  signal?: AbortSignal;
};
// A fresh Response per call: a cloned body cannot be read or cancelled on
// its own (a tee branch waits for the other).
type Reply = Error | (() => Response | Promise<Response>);

let handler: Handler | null = null;
let env: Record<string, string | undefined> = {};
let replies: Record<string, Reply> = {};
let calls: Call[] = [];

const realFetch = globalThis.fetch;

const loadWorker = async (): Promise<Handler> => {
  if (handler) return handler;
  (globalThis as unknown as { Deno: unknown }).Deno = {
    serve: (h: Handler) => {
      handler = h;
    },
    env: { get: (key: string) => env[key] },
  };
  // A computed URL keeps tsc from type-checking the Deno file as Node code.
  const file = pathToFileURL(
    path.join(
      process.cwd(),
      "supabase/functions/lifecycle-email-worker/index.ts",
    ),
  ).href;
  await import(file);
  assert.ok(handler, "the worker registers one Deno.serve handler");
  return handler;
};

const setUp = (jobs: Reply, lifecycle?: Reply) => {
  env = {
    LIFECYCLE_PROCESSOR_SECRET: SECRET,
    NEXT_PUBLIC_APP_URL: `${APP_URL}/`,
  };
  calls = [];
  replies = {
    [JOBS_URL]: jobs,
    [LIFECYCLE_URL]:
      lifecycle ??
      (() =>
        new Response(JSON.stringify({ ok: true, sent: 3 }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        })),
  };
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ""),
      signal: init?.signal ?? undefined,
    });
    const reply = replies[url];
    if (!reply) throw new Error(`unexpected fetch ${url}`);
    if (reply instanceof Error) throw reply;
    return reply();
  }) as typeof fetch;
};

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const callWorker = async (secret = SECRET) =>
  (await loadWorker())(
    new Request("http://edge.test/functions/v1/lifecycle-email-worker", {
      method: "POST",
      headers: { "x-lifecycle-processor-secret": secret },
    }),
  );

const json = (status: number, body: Record<string, unknown>) => () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

for (const [label, jobs, expected] of [
  [
    "the jobs route accepted the tick",
    json(202, { ok: true, accepted: true }),
    "202",
  ],
  ["BACKGROUND_JOBS is off", json(200, { ok: true, disabled: true }), "200"],
  ["the app refused the secret", json(401, { error: "Unauthorized" }), "401"],
  // Fix round 11: only the jobs route's own answer gives a bare status.
  [
    "no jobs route at that address",
    () => new Response("<html>not found</html>", { status: 404 }),
    "unexpected-404",
  ],
  ["the app could not be reached", new TypeError("fetch failed"), "error"],
] as const) {
  test(`x-dockosha-jobs-tick is ${expected} when ${label}, and the lifecycle answer is unchanged`, async () => {
    setUp(jobs);
    const response = await callWorker();
    assert.equal(response.headers.get("x-dockosha-jobs-tick"), expected);
    // The lifecycle answer passes through as before: status, type and body.
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.deepEqual(await response.json(), { ok: true, sent: 3 });
  });
}

test("the jobs call is the hosted tick: POST, the processor secret as a bearer token, and no wait", async () => {
  setUp(json(202, { ok: true, accepted: true }));
  await callWorker();
  const jobs = calls.filter((call) => call.url === JOBS_URL);
  assert.equal(jobs.length, 1, "one jobs call per worker run");
  assert.equal(jobs[0].method, "POST");
  assert.equal(jobs[0].headers.get("authorization"), `Bearer ${SECRET}`);
  assert.deepEqual(
    JSON.parse(jobs[0].body),
    {},
    "no wait and no budget: the route answers 202",
  );
  const lifecycle = calls.filter((call) => call.url === LIFECYCLE_URL);
  assert.equal(lifecycle.length, 1);
  assert.deepEqual(JSON.parse(lifecycle[0].body), {
    limit: 25,
    includeBackfills: true,
    includeInactiveSweep: true,
  });
});

test("a failing lifecycle answer still passes through, with the jobs header beside it", async () => {
  setUp(
    json(202, { ok: true, accepted: true }),
    json(500, { error: "Server error" }),
  );
  const response = await callWorker();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Server error" });
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
});

test("the header waits for a slow jobs answer instead of reporting error too early", async () => {
  setUp(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return json(202, { ok: true, accepted: true })();
  });
  const response = await callWorker();
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
});

test("a wrong secret gets 401 with no app call and no jobs header", async () => {
  setUp(json(202, { ok: true, accepted: true }));
  const response = await callWorker("not-the-secret");
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), null);
  assert.equal(calls.length, 0);
});

// Fix round 10: after the secret check every answer carries the header, so
// a missing header means only an older deployed worker.
for (const [label, jobs, expected] of [
  ["the jobs call worked", json(202, { ok: true, accepted: true }), "202"],
  ["the jobs call failed too", new TypeError("fetch failed"), "error"],
] as const) {
  test(`a lifecycle call that throws answers 502 with the jobs header (${expected}) when ${label}`, async () => {
    setUp(jobs, new TypeError("error sending request"));
    const response = await callWorker();
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(await response.json(), {
      error: "Could not reach the lifecycle processor",
    });
    assert.equal(response.headers.get("x-dockosha-jobs-tick"), expected);
    assert.equal(
      calls.filter((call) => call.url === JOBS_URL).length,
      1,
      "the jobs call is still made once",
    );
  });
}

test("no NEXT_PUBLIC_APP_URL secret answers 500 with no-app-url and makes no call", async () => {
  setUp(json(202, { ok: true, accepted: true }));
  env = { LIFECYCLE_PROCESSOR_SECRET: SECRET };
  const response = await callWorker();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "NEXT_PUBLIC_APP_URL is not configured",
  });
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "no-app-url");
  assert.equal(calls.length, 0);
});

test("a request that is not a POST gets 405 with no header and no call", async () => {
  setUp(json(202, { ok: true, accepted: true }));
  const response = await (
    await loadWorker()
  )(
    new Request("http://edge.test/functions/v1/lifecycle-email-worker", {
      method: "GET",
      headers: { "x-lifecycle-processor-secret": SECRET },
    }),
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), null);
  assert.equal(calls.length, 0);
});

// Fix round 11: the header names what answered the jobs call. "202", "200"
// and "401" only for the jobs route's own answer (its status and its JSON,
// no redirect); a redirect gives redirected-<status>, any other answer
// unexpected-<status>, an answer that cannot be read "error".

const html =
  (status: number, text = "<html>Sign in</html>") =>
  () =>
    new Response(text, { status, headers: { "content-type": "text/html" } });

/** A Response built by hand has redirected false; fetch sets it after a followed redirect. */
const redirected = (reply: () => Response) => () => {
  const response = reply();
  Object.defineProperty(response, "redirected", { value: true });
  return response;
};

for (const [label, jobs, expected] of [
  [
    "a redirect ends at a sign-in page that answers 200",
    redirected(html(200)),
    "redirected-200",
  ],
  [
    "a redirect ends at the jobs route, which accepted the tick",
    redirected(json(202, { ok: true, accepted: true })),
    "redirected-202",
  ],
  [
    "a redirect ends at the jobs route with the switch off",
    redirected(json(200, { ok: true, disabled: true })),
    "redirected-200",
  ],
  [
    "a cross-origin redirect dropped the secret and the route refused",
    redirected(json(401, { error: "Unauthorized" })),
    "redirected-401",
  ],
  ["an HTML page answers 200 with no redirect", html(200), "unexpected-200"],
  [
    "an HTML protection wall answers 401 with no redirect",
    html(401),
    "unexpected-401",
  ],
  ["a protection wall answers 403", html(403), "unexpected-403"],
  ["a proxy answers 502", html(502, "Bad gateway"), "unexpected-502"],
  [
    "the app crashes with the route's error shape",
    json(500, { error: "Server error" }),
    "unexpected-500",
  ],
  [
    "the route refuses the body (400, not possible with {})",
    json(400, { error: "Invalid input" }),
    "unexpected-400",
  ],
  [
    "a 200 JSON answer that is not the switch-off answer",
    json(200, { ok: true }),
    "unexpected-200",
  ],
  [
    "a 202 JSON answer that is not the accepted answer",
    json(202, { ok: true, disabled: true }),
    "unexpected-202",
  ],
  [
    "a 401 JSON answer that is not the route's",
    json(401, { error: "Authentication required" }),
    "unexpected-401",
  ],
  [
    "a 200 answer whose JSON is not an object",
    () => new Response("true", { status: 200 }),
    "unexpected-200",
  ],
  [
    "an answer with no body (204)",
    () => new Response(null, { status: 204 }),
    "unexpected-204",
  ],
  [
    "the answer's body cannot be read",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      ),
    "error",
  ],
] as const) {
  test(`round 11: x-dockosha-jobs-tick is ${expected} when ${label}, and the lifecycle answer is unchanged`, async () => {
    setUp(jobs);
    const response = await callWorker();
    assert.equal(response.headers.get("x-dockosha-jobs-tick"), expected);
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.deepEqual(await response.json(), { ok: true, sent: 3 });
  });
}

test("round 11: the header waits for a jobs body that arrives late", async () => {
  setUp(
    () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            controller.enqueue(
              new TextEncoder().encode('{"ok":true,"accepted":true}'),
            );
            controller.close();
          },
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      ),
  );
  const response = await callWorker();
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
});

for (const status of [204, 205, 304]) {
  test(`round 11: a lifecycle ${status} passes through with no body and the jobs header`, async () => {
    setUp(
      json(202, { ok: true, accepted: true }),
      () => new Response(null, { status }),
    );
    const response = await callWorker();
    assert.equal(response.status, status);
    assert.equal(response.body, null);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
  });
}

test("round 11: a failure while building the answer gives 500 Worker failed with the jobs header", async () => {
  // A status the Response constructor refuses (outside 200-599).
  setUp(
    json(202, { ok: true, accepted: true }),
    () =>
      ({
        status: 600,
        redirected: false,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => "{}",
      }) as unknown as Response,
  );
  const response = await callWorker();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Worker failed" });
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
});

test("round 11: a redirected lifecycle answer passes through unchanged", async () => {
  setUp(
    redirected(html(200)),
    redirected(html(200, "<html>Sign in to continue</html>")),
  );
  const response = await callWorker();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html");
  assert.equal(await response.text(), "<html>Sign in to continue</html>");
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "redirected-200");
});

// Fix round 12: the jobs call, body read included, has a 10 s limit. Past it
// the worker aborts the call and answers with the lifecycle answer and
// "timeout". The clock is mocked, so these tests do not wait 10 real seconds.

const LIMIT_MS = 10_000;
const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const jobsCall = () => calls.find((call) => call.url === JOBS_URL);

/** Starts the worker call and reports whether it has answered yet. */
const startWorker = () => {
  let settled = false;
  const answer = callWorker().then((response) => {
    settled = true;
    return response;
  });
  return { answer, settled: () => settled };
};

const expectLifecycleAnswerWithTimeout = async (response: Response) => {
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "timeout");
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-type"),
    "application/json; charset=utf-8",
  );
  assert.deepEqual(await response.json(), { ok: true, sent: 3 });
};

for (const [label, jobs] of [
  [
    "a jobs answer that starts and never finishes",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"ok":true'));
          },
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      ),
  ],
  [
    "a jobs server that never sends a status line",
    () => new Promise<Response>(() => {}),
  ],
  [
    "a jobs answer that completes after 12 seconds",
    () =>
      new Promise<Response>((resolve) =>
        setTimeout(
          () => resolve(json(202, { ok: true, accepted: true })()),
          12_000,
        ),
      ),
  ],
] as const) {
  test(`round 12: ${label} gives the lifecycle answer with timeout after 10 seconds, and the call is aborted`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    setUp(jobs);
    const run = startWorker();
    await flush();
    t.mock.timers.tick(LIMIT_MS - 1);
    await flush();
    assert.equal(run.settled(), false, "no answer before the limit");
    assert.equal(jobsCall()?.signal?.aborted, false);
    t.mock.timers.tick(1);
    await expectLifecycleAnswerWithTimeout(await run.answer);
    assert.equal(jobsCall()?.signal?.aborted, true, "the jobs call is aborted");
  });
}

test("round 12: a fetch that rejects on abort still gives timeout, with no unhandled rejection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    setUp(
      () =>
        new Promise<Response>((_, reject) => {
          const signal = jobsCall()?.signal;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const run = startWorker();
    await flush();
    t.mock.timers.tick(LIMIT_MS);
    await expectLifecycleAnswerWithTimeout(await run.answer);
    await flush();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("round 12: a jobs answer just inside the limit still gives 202", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  setUp(
    () =>
      new Promise<Response>((resolve) =>
        setTimeout(
          () => resolve(json(202, { ok: true, accepted: true })()),
          LIMIT_MS - 100,
        ),
      ),
  );
  const run = startWorker();
  await flush();
  t.mock.timers.tick(LIMIT_MS - 100);
  const response = await run.answer;
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
  assert.equal(
    jobsCall()?.signal?.aborted,
    false,
    "a call in time is not aborted",
  );
});

test("round 12: the jobs call carries an abort signal and a normal tick answers at once with 202", async () => {
  setUp(json(202, { ok: true, accepted: true }));
  const started = performance.now();
  const response = await callWorker();
  assert.equal(response.headers.get("x-dockosha-jobs-tick"), "202");
  assert.ok(jobsCall()?.signal instanceof AbortSignal);
  assert.ok(performance.now() - started < 1_000, "no wait on the limit");
});
