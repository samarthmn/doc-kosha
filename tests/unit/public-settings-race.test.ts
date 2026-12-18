import assert from "node:assert/strict";
import test from "node:test";

// Minimal server env so the service client can be built.
Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "dummy",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  R2_ACCESS_KEY_ID: "dummy",
  R2_SECRET_ACCESS_KEY: "dummy",
  R2_ENDPOINT: "http://localhost:9000",
  SMTP_HOST: "localhost",
  SMTP_PORT: "1025",
  SENDER_EMAIL: "t@t.co",
  NOTIFICATION_SENDER_EMAIL: "t@t.co",
  FOUNDER_SENDER_EMAIL: "t@t.co",
  SUPABASE_SERVICE_ROLE_KEY: "dummy",
  COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
});

// DK-52: a custom-slug page and its metadata look up the workspace's public
// language in the same request. Next replays an identical GET fetch within a
// request (unless the request carries a signal), so a re-read after a lost
// insert race saw the first, empty answer and the page threw.

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000052";
const ROW = {
  workspace_id: WORKSPACE_ID,
  default_public_language: "en",
  updated_by: null,
  created_at: "2026-12-13T00:00:00Z",
  updated_at: "2026-12-13T00:00:00Z",
};

type Call = { method: string; replayed: boolean };

/**
 * A fake PostgREST for `workspace_public_settings` behind Next-style GET
 * replay: the first GET without a signal is the answer every later GET
 * without a signal gets. `rowExists` is the database state.
 */
const installFakeRest = (options: {
  rowExists: () => boolean;
  insertConflicts: boolean;
}): { calls: Call[]; restore: () => void } => {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  let firstGet: string | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = String(input instanceof Request ? input.url : input);
    assert.match(url, /workspace_public_settings/);
    if (method === "GET") {
      const live = JSON.stringify(options.rowExists() ? [ROW] : []);
      const replayed = !init?.signal && firstGet !== null;
      if (!init?.signal && firstGet === null) firstGet = live;
      calls.push({ method, replayed });
      return new Response(replayed ? firstGet : live, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    calls.push({ method, replayed: false });
    if (options.insertConflicts) {
      return new Response(
        JSON.stringify({
          code: "23505",
          message:
            'duplicate key value violates unique constraint "workspace_public_settings_pkey"',
          details: null,
          hint: null,
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(ROW), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
};

test("a public view reads the workspace language and writes nothing", async () => {
  const { resolveEffectivePublicLanguage } =
    await import("@/modules/public-links/server/settings");
  const fake = installFakeRest({
    rowExists: () => false,
    insertConflicts: false,
  });
  try {
    const languages = await Promise.all([
      resolveEffectivePublicLanguage({ workspaceId: WORKSPACE_ID }),
      resolveEffectivePublicLanguage({ workspaceId: WORKSPACE_ID }),
    ]);
    assert.deepEqual(languages, ["en", "en"]);
    assert.deepEqual(
      fake.calls.filter((call) => call.method !== "GET"),
      [],
      "no insert from a public view",
    );
  } finally {
    fake.restore();
  }
});

test("ensure re-reads past the replayed GET after losing the insert race", async () => {
  const { ensureWorkspacePublicSettings } =
    await import("@/modules/public-links/server/settings");
  // The row is missing at the first read; another request inserts it before
  // this one, so this insert gets 23505.
  let reads = 0;
  const fake = installFakeRest({
    rowExists: () => {
      reads += 1;
      return reads > 1;
    },
    insertConflicts: true,
  });
  try {
    const row = await ensureWorkspacePublicSettings(WORKSPACE_ID);
    assert.equal(row.workspace_id, WORKSPACE_ID);
    assert.equal(row.default_public_language, "en");
    assert.deepEqual(
      fake.calls.map((call) => call.method),
      ["GET", "POST", "GET"],
    );
    assert.equal(fake.calls[2]?.replayed, false, "the re-read is live");
  } finally {
    fake.restore();
  }
});
