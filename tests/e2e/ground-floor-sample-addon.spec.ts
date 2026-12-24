import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import Stripe from "stripe";
import type { Database } from "../../src/types/generated/supabase";
import { getAuthUserIdByEmail, insertDataRoom } from "./helpers/db";
import { getE2EEnv } from "./helpers/env";
import { waitForMailpitMessages } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";

// Sprint 3 (DK-70), task 1: with the public sample add-on linked
// (tests/fixtures/sample-addon), each of the seven extension points answers.
// Runs only when that add-on is the one linked:
//
//   pnpm premium:link --path tests/fixtures/sample-addon/prebuilt
//   pnpm exec playwright test --grep @sample-addon
//   pnpm premium:unlink
//
// Server hooks write a log line ("[extension:sample] …") and nothing else, so
// this spec triggers each hook and prints a [hook-trigger] line; the run's
// server log is checked for the three hook lines afterwards.

const manifestPath = ".premium/dockosha-addon.json";
const SAMPLE_LINKED =
  existsSync(manifestPath) &&
  (JSON.parse(readFileSync(manifestPath, "utf8")) as { id?: string }).id ===
    "sample";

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
    const text = existsSync(".env.local")
      ? readFileSync(".env.local", "utf8")
      : "";
    for (const key of ["LIFECYCLE_PROCESSOR_SECRET", "COOKIE_SECRET"]) {
      const match = text.match(new RegExp(`^${key}=["']?([^"'\\n]+)`, "m"));
      if (match) secrets.push(match[1]);
    }
  } catch {
    // no local env file
  }
  return secrets;
};

const tick = async (page: Page) => {
  for (const secret of processorSecrets()) {
    const res = await page.request.post("/api/internal/jobs/process", {
      headers: { authorization: `Bearer ${secret}` },
      data: { wait: true, budgetMs: 10_000 },
    });
    if (res.status() === 200) return;
  }
  throw new Error("no processor secret the server accepts");
};

const jobRow = async (id: string) =>
  (
    await db()
      .from("background_jobs" as never)
      .select("status, steps, progress, last_error_code")
      .eq("id", id)
      .single()
  ).data as unknown as {
    status: string;
    steps: number;
    progress: { step?: number } | null;
    last_error_code: string | null;
  };

const enqueue = async (type: string, workspaceId: string) => {
  const { data, error } = await db().rpc(
    "enqueue_background_job" as never,
    {
      p_type: type,
      p_workspace_id: workspaceId,
      p_payload: { from: "sample-addon-spec" },
      p_actor: { type: "system", ref: "e2e" },
      p_idempotency_key: `sample-addon-spec:${randomUUID()}`,
      p_max_attempts: 1,
    } as never,
  );
  if (error) throw new Error(error.message);
  const id = (data as { id?: string } | null)?.id;
  expect(id, JSON.stringify(data)).toBeTruthy();
  return String(id);
};

test.describe("Ground floor: the sample add-on's seven extension points @sample-addon", () => {
  test.skip(!SAMPLE_LINKED, "link tests/fixtures/sample-addon/prebuilt first");

  let context: BrowserContext;
  let page: Page;
  let workspaceId: string;
  let email: string;
  let ownerId: string;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    context = await browser.newContext();
    page = await context.newPage();
    const workspace = await provisionCoreWorkspace(page);
    workspaceId = workspace.workspaceId;
    email = workspace.email;
    ownerId = await getAuthUserIdByEmail(email);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("1 routes: the add-on's routes answer under /api/x/, others are not found", async ({
    browser,
  }) => {
    const ping = await page.request.get("/api/x/sample/ping");
    expect(ping.status()).toBe(200);
    expect(await ping.json()).toEqual({
      ok: true,
      addon: "sample",
      revision: "sample-1",
    });
    const me = await page.request.get("/api/x/sample/me");
    expect(me.status()).toBe(200);
    expect(await me.json()).toEqual({ userId: ownerId });
    const anonymous = await browser.newContext();
    try {
      expect((await anonymous.request.get("/api/x/sample/me")).status()).toBe(
        401,
      );
    } finally {
      await anonymous.close();
    }
    expect(
      (await page.request.get("/api/x/sample/nothing-here")).status(),
    ).toBe(404);
  });

  test("2 screens: the add-on's pages render under /x/, others are not found", async () => {
    await page.goto("/x/sample");
    await expect(page.getByTestId("sample-addon-home")).toBeVisible({
      timeout: 30_000,
    });
    await page.getByRole("button", { name: "Check the sample route" }).click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Route answered (sample-1)." }),
    ).toBeVisible();
    await page.goto("/x/sample/items/abc-123");
    await expect(page.getByTestId("sample-addon-item")).toContainText(
      "abc-123",
    );
    const missing = await page.goto("/x/not-a-screen");
    // The not-found page streams after the signed-in layout, so the HTTP
    // status can be 200; the page itself must be the not-found page.
    console.log(`[fact] unknown add-on screen: HTTP ${missing?.status()}`);
    await expect(
      page.getByRole("heading", { name: "This page doesn’t exist" }),
    ).toBeVisible();
  });

  test("3 slots: the audit log screen shows the add-on's control", async () => {
    const room = await insertDataRoom({
      workspaceId,
      userId: ownerId,
      name: "Sample slot room",
    });
    await page.goto(`/data-rooms/${room.id}/audit-log`);
    await expect(page.getByRole("list", { name: "Audit entries" })).toBeVisible(
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("sample-addon-slot")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Sample action" }),
    ).toBeVisible();
  });

  test("4 server hooks: room creation and a dead job reach the add-on", async () => {
    const created = await page.request.post("/api/data-rooms/create", {
      data: {
        workspaceId,
        name: `Hook room ${randomUUID().slice(0, 8)}`,
        requestKey: randomUUID(),
        folders: [],
      },
    });
    const createdBody = (await created.json()) as { room?: { id: string } };
    expect(created.status(), JSON.stringify(createdBody)).toBeLessThan(300);
    console.log(
      `[hook-trigger] dataRoom.created ${createdBody.room?.id ?? "none"}`,
    );

    // A job type with no handler ends dead after its one attempt.
    const deadId = await enqueue("sample.missing", workspaceId);
    await expect
      .poll(
        async () => {
          await tick(page);
          return (await jobRow(deadId)).status;
        },
        { timeout: 60_000 },
      )
      .toBe("dead");
    console.log(`[hook-trigger] job.dead ${deadId}`);
  });

  test("5 job handlers: the add-on's job runs in two steps and finishes", async () => {
    const id = await enqueue("sample.echo", workspaceId);
    await expect
      .poll(
        async () => {
          await tick(page);
          return (await jobRow(id)).status;
        },
        { timeout: 60_000 },
      )
      .toBe("succeeded");
    const row = await jobRow(id);
    expect(row.steps).toBe(2);
    expect(row.progress?.step).toBe(2);
  });

  test("6 emails: the add-on's email goes to the member's own address", async () => {
    const sent = await page.request.post("/api/x/sample/email", {
      headers: { "content-type": "application/json" },
      data: {},
    });
    expect(sent.status()).toBe(200);
    expect(await sent.json()).toEqual({ sent: true });
    const [mail] = await waitForMailpitMessages({
      to: email,
      contentIncludes: "This message comes from the DocKosha sample add-on.",
    });
    expect(mail.subject).toBe("Hello from the sample add-on");
  });

  test("7 viewer text: the add-on's text comes back in all four languages", async () => {
    const expected: Record<string, string> = {
      en: "Hello from the sample add-on.",
      fr: "Bonjour de la part du module d'exemple.",
      es: "Hola desde el complemento de ejemplo.",
      de: "Hallo vom Beispiel-Add-on.",
    };
    for (const [language, text] of Object.entries(expected)) {
      const res = await page.request.get(
        `/api/x/sample/viewer-text/${language}`,
      );
      expect(res.status()).toBe(200);
      const body = (await res.json()) as { messages: Record<string, string> };
      expect(body.messages["sample.greeting"], language).toBe(text);
    }
    expect(
      (await page.request.get("/api/x/sample/viewer-text/it")).status(),
    ).toBe(400);
  });

  // Pre-AI (DK-82), item 6 (a): extension API 2 adds a settings tab, a route
  // under /api/v1 and a billing event handler.
  test("8 version 2: the settings tab, the /api/v1 route and the billing handler answer", async () => {
    const api = await page.request.get("/api/v1/sample/ping");
    expect(api.status()).toBe(200);
    expect(await api.json()).toMatchObject({
      ok: true,
      addon: "sample",
      revision: "sample-1",
    });
    expect(api.headers()["x-dockosha-api-version"]).toBe("1");
    expect(api.headers()["x-request-id"]).toBeTruthy();

    await page.goto("/settings?tab=addon-sample");
    const tab = page.getByTestId("sample-addon-settings-tab");
    await expect(tab).toBeVisible({ timeout: 30_000 });
    await expect(tab).toContainText("You own this workspace.");
    await tab.getByRole("button", { name: "Check the API route" }).click();
    await expect(
      tab
        .getByRole("status")
        .filter({ hasText: "API route answered (sample-1" }),
    ).toBeVisible();

    // A signed checkout event the sample started reaches its handler after
    // Core's own work; the handler only logs it (checked in the run's log).
    const text = existsSync(".env.local")
      ? readFileSync(".env.local", "utf8")
      : "";
    const secret =
      process.env.STRIPE_WEBHOOK_SECRET ??
      text.match(/^STRIPE_WEBHOOK_SECRET=["']?([^"'\n]+)/m)?.[1];
    test.skip(!secret, "no local STRIPE_WEBHOOK_SECRET");
    const eventId = `evt_sample_${randomUUID().replace(/-/g, "")}`;
    const payload = JSON.stringify({
      id: eventId,
      object: "event",
      type: "checkout.session.completed",
      api_version: "2025-11-17.clover",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: `cs_test_sample_${randomUUID().replace(/-/g, "")}`,
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          metadata: { workspace_id: workspaceId, dockosha_addon_id: "sample" },
        },
      },
    });
    const signer = new Stripe("sk_test_simulated_signer");
    const res = await page.request.post("/stripe/webhook/v1", {
      headers: {
        "stripe-signature": signer.webhooks.generateTestHeaderString({
          payload,
          secret: secret as string,
        }),
        "content-type": "application/json",
      },
      data: payload,
    });
    expect(res.status()).toBe(200);
    console.log(`[hook-trigger] billing checkout.session.completed ${eventId}`);
  });
});
