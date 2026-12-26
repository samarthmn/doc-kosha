import * as nodeModule from "node:module";
import path from "node:path";

import type { NextRequest } from "next/server";

import { startFakeStripe, type FakeStripe } from "../../e2e/helpers/fakeStripe";
import { OWNER } from "./signedInSupabaseClient";

export { OWNER };

// Runs the real billing routes and the real webhook code against two
// in-memory stand-ins: the simulated Stripe API the browser tests use, and
// the few database tables billing reads and writes. The signed-in user is the
// only part that is replaced, because the real one needs Next's request
// cookies. Nothing leaves this process.

type Row = Record<string, unknown>;

type Resolve<Result> = (specifier: string, context: unknown) => Result;
// Node 24 has it; the installed Node types do not describe it yet.
const { registerHooks } = nodeModule as unknown as {
  registerHooks: (hooks: {
    resolve: <Result>(
      specifier: string,
      context: unknown,
      nextResolve: Resolve<Result>,
    ) => Result;
  }) => { deregister: () => void };
};

const SUPABASE_URL = "http://database.test";

Object.assign(process.env, {
  NEXT_PUBLIC_APP_ENV: "local",
  NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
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
  STRIPE_MODE: "local",
  STRIPE_SECRET_KEY: "sk_test_simulated",
});

export const WORKSPACE_ID = "00000000-0000-4000-8000-0000000000bb";

// The local price ids (src/modules/billing/stripePriceIds.ts, mode "local").
export const PRICE = {
  essentialMonth: "price_1StnyeEVxYZwOuOPwJeG6Ckt",
  plusMonth: "price_1StnzEEVxYZwOuOPw4foRrTX",
};
const PRICES = {
  [PRICE.essentialMonth]: { plan: "essential", interval: "month" as const },
  price_1StnzsEVxYZwOuOPuP6pzNmp: {
    plan: "essential",
    interval: "year" as const,
  },
  [PRICE.plusMonth]: { plan: "plus", interval: "month" as const },
  price_1Sto0CEVxYZwOuOPKLrdWmgK: { plan: "plus", interval: "year" as const },
};

type Database = {
  tables: Record<string, Row[]>;
  /** Runs once, right before the next write to workspace_subscriptions. */
  beforeNextWrite: (() => void) | null;
  /** The next write to workspace_subscriptions fails. */
  failNextWrite: boolean;
  /** Templates of the emails billing asked to send. */
  emails: string[];
};

const database: Database = {
  tables: {},
  beforeNextWrite: null,
  failNextWrite: false,
  emails: [],
};

const matches = (row: Row, params: URLSearchParams): boolean => {
  for (const [column, filter] of params) {
    if (
      ["select", "on_conflict", "columns", "order", "limit"].includes(column)
    ) {
      continue;
    }
    const value = row[column] ?? null;
    if (filter === "is.null") {
      if (value !== null) return false;
    } else if (filter.startsWith("eq.")) {
      if (value === null || String(value) !== filter.slice(3)) return false;
    } else if (filter.startsWith("neq.")) {
      if (value !== null && String(value) === filter.slice(4)) return false;
    } else {
      throw new Error(`fake database has no filter ${column}=${filter}`);
    }
  }
  return true;
};

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const entitled = (row: Row | undefined): boolean => {
  if (!row) return false;
  const end =
    row.status === "trialing" ? row.trial_ends_at : row.current_period_ends_at;
  if (row.status === "trialing" && !end) return false;
  if (row.status !== "active" && row.status !== "trialing") return false;
  return !end || new Date(String(end)).getTime() > Date.now();
};

const answerDatabase = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const method = request.method;
  const name = url.pathname.replace(/^\/rest\/v1\//, "");
  const body = method === "GET" ? null : await request.json().catch(() => null);

  if (url.pathname.startsWith("/auth/v1/admin/users/")) {
    return json({ ...OWNER, aud: "authenticated" });
  }
  if (name === "rpc/workspace_has_entitlement") {
    return json(entitled(database.tables.workspace_subscriptions[0]));
  }
  if (name === "rpc/claim_email_delivery") {
    database.emails.push(String((body as Row).p_template));
    return json([
      { claim_status: "sent", delivery_id: null, claim_token: null },
    ]);
  }
  if (name.startsWith("rpc/")) return json(null);

  let rows = (database.tables[name] ??= []);
  const single = (request.headers.get("accept") ?? "").includes("pgrst.object");
  const answer = (found: Row[]) => {
    if (!single) {
      return json(found, 200, {
        "content-range": `*/${found.length}`,
      });
    }
    return found.length === 1
      ? json(found[0])
      : json(
          {
            code: "PGRST116",
            message: "no single row",
            details: `The result contains ${found.length} rows`,
            hint: null,
          },
          406,
        );
  };

  if (method === "HEAD" || method === "GET") {
    const found = rows.filter((row) => matches(row, url.searchParams));
    return method === "HEAD"
      ? json(null, 200, { "content-range": `*/${found.length}` })
      : answer(found.map((row) => ({ ...row })));
  }

  if (name === "workspace_subscriptions") {
    const run = database.beforeNextWrite;
    database.beforeNextWrite = null;
    run?.();
    // The hook may have replaced the rows.
    rows = database.tables[name];
    if (database.failNextWrite) {
      database.failNextWrite = false;
      return json({ code: "XX000", message: "simulated failure" }, 500);
    }
  }

  if (method === "PATCH") {
    const found = rows.filter((row) => matches(row, url.searchParams));
    for (const row of found) Object.assign(row, body);
    return answer(found);
  }
  if (method === "POST") {
    const incoming = body as Row;
    const existing = rows.find(
      (row) => row.workspace_id === incoming.workspace_id,
    );
    if (existing) {
      if (!(request.headers.get("prefer") ?? "").includes("merge-duplicates")) {
        return json({ code: "23505", message: "duplicate key" }, 409);
      }
      Object.assign(existing, incoming);
      return answer([existing]);
    }
    const row = { ...incoming };
    rows.push(row);
    return answer([row]);
  }
  throw new Error(`fake database has no ${method} ${name}`);
};

export type BillingHarness = {
  stripe: FakeStripe;
  database: Database;
  /** The workspace's stored subscription. */
  row: () => Row | undefined;
  setRow: (fields: Row | null) => void;
  /** Forgets everything, and adds one owner with one workspace. */
  reset: () => void;
  close: () => Promise<void>;
};

export const startBillingHarness = async (): Promise<BillingHarness> => {
  const stripe = await startFakeStripe({ port: 0, prices: PRICES });
  process.env.STRIPE_API_BASE_URL = stripe.url;

  const replacements = [
    {
      specifier: /lib\/supabase\/serverClient$/,
      file: path.join(import.meta.dirname, "signedInSupabaseClient.ts"),
    },
    // Next resolves this marker package to its empty module on the server.
    {
      specifier: /^server-only$/,
      file: path.resolve("node_modules/server-only/empty.js"),
    },
  ];
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      nextResolve(
        replacements.find((r) => r.specifier.test(specifier))?.file ??
          specifier,
        context,
      ),
  });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith(SUPABASE_URL)) {
      throw new Error(`unexpected request to ${request.url}`);
    }
    return answerDatabase(request);
  };

  return {
    stripe,
    database,
    row: () => database.tables.workspace_subscriptions[0],
    setRow: (fields) => {
      database.tables.workspace_subscriptions = fields
        ? [
            {
              workspace_id: WORKSPACE_ID,
              plan_id: "plus",
              billing_interval: "month",
              provider: "stripe",
              provider_customer_id: null,
              provider_subscription_id: null,
              status: "active",
              trial_started_at: null,
              trial_ends_at: null,
              trial_used_at: null,
              current_period_started_at: null,
              current_period_ends_at: null,
              cancel_at_period_end: false,
              updated_at: "2026-01-01T00:00:00.123456+00:00",
              ...fields,
            },
          ]
        : [];
    },
    reset: () => {
      stripe.reset();
      database.beforeNextWrite = null;
      database.failNextWrite = false;
      database.emails.length = 0;
      database.tables = {
        workspaces: [{ id: WORKSPACE_ID, name: "Acme", created_by: OWNER.id }],
        workspace_subscriptions: [],
      };
    },
    close: async () => {
      globalThis.fetch = realFetch;
      hooks.deregister();
      await stripe.close();
    },
  };
};

type RouteHandler = (request: NextRequest) => Promise<Response>;

/** Calls a route the way the browser does and reads the JSON answer. */
export const callRoute = async (
  handler: RouteHandler,
  body: Row,
): Promise<{ status: number; body: Row }> => {
  const response = await handler(
    new Request("http://localhost:3000/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as NextRequest,
  );
  return { status: response.status, body: (await response.json()) as Row };
};
