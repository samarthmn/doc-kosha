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
type Call = { url: string; method: string; headers: Headers; body: string };
// A fresh Response per call: a cloned body cannot be cancelled on its own
// (a tee branch waits for the other), and the worker cancels the jobs body.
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
  [
    "no jobs route at that address",
    () => new Response("<html>not found</html>", { status: 404 }),
    "404",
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
