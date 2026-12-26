import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import Stripe from "stripe";
import type { Database } from "../../src/types/generated/supabase";
import { startFakeStripe, type FakeStripe } from "./helpers/fakeStripe";
import { getE2EEnv } from "./helpers/env";
import { insertDataRoom, upsertFreeWorkspaceSubscription } from "./helpers/db";
import { findMailpitMessages } from "./helpers/mailpit";
import { provisionCoreWorkspace } from "./helpers/provision";

// Sprint 3 (DK-70), task 7 (with tasks 4 and 6): checkout, plan changes and
// cancellation give the expected effective plan, a trial that converts keeps
// export, a trial that ends stops export while audit viewing stays, and a
// cancelled checkout or a repeated callback adds nothing.
//
// Stripe is simulated (helpers/fakeStripe.ts). The app talks to it only when
// it runs locally with STRIPE_API_BASE_URL set, so this spec runs only then:
//
//   STRIPE_API_BASE_URL=http://127.0.0.1:12111 STRIPE_SECRET_KEY=sk_test_simulated \
//     pnpm exec playwright test --grep @billing-sim
//
// Without those settings the app would call Stripe's own test API, so every
// test here is skipped. Webhooks are signed with the app's local webhook
// secret from .env.local.

const FAKE_PORT = 12111;
const FAKE_URL = `http://127.0.0.1:${FAKE_PORT}`;
const SIMULATED =
  process.env.STRIPE_API_BASE_URL === FAKE_URL &&
  (process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_simulated");

// The local price ids (src/modules/billing/stripePriceIds.ts, mode "local").
const PRICES = {
  price_1StnyeEVxYZwOuOPwJeG6Ckt: { plan: "essential", interval: "month" },
  price_1StnzsEVxYZwOuOPuP6pzNmp: { plan: "essential", interval: "year" },
  price_1StnzEEVxYZwOuOPw4foRrTX: { plan: "plus", interval: "month" },
  price_1Sto0CEVxYZwOuOPKLrdWmgK: { plan: "plus", interval: "year" },
  price_1StnzVEVxYZwOuOP6oVJLsla: { plan: "max", interval: "month" },
  price_1Sto0ZEVxYZwOuOPuFEpT2eg: { plan: "max", interval: "year" },
} as const;

const webhookSecret = (): string => {
  const fromEnv = process.env.STRIPE_WEBHOOK_SECRET;
  if (fromEnv) return fromEnv;
  const text = readFileSync(".env.local", "utf8");
  const match = text.match(/^STRIPE_WEBHOOK_SECRET=["']?([^"'\n]+)/m);
  if (!match) throw new Error("no local STRIPE_WEBHOOK_SECRET in .env.local");
  return match[1];
};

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

const signer = new Stripe("sk_test_simulated_signer");

test.describe("Ground floor: checkout, plan changes and trials @ground-floor @billing-sim", () => {
  test.skip(
    !SIMULATED,
    `needs STRIPE_API_BASE_URL=${FAKE_URL} and STRIPE_SECRET_KEY=sk_test_simulated… so no call reaches Stripe`,
  );

  let fake: FakeStripe;
  const contexts: BrowserContext[] = [];

  test.beforeAll(async () => {
    fake = await startFakeStripe({ port: FAKE_PORT, prices: PRICES });
  });

  test.afterAll(async () => {
    for (const context of contexts) await context.close();
    await fake?.close();
  });

  const newOwner = async (
    browser: import("@playwright/test").Browser,
  ): Promise<{ page: Page; workspaceId: string; email: string }> => {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    const workspace = await provisionCoreWorkspace(page);
    // Start every owner on Free, as a new workspace is.
    await upsertFreeWorkspaceSubscription(workspace.workspaceId);
    return { page, workspaceId: workspace.workspaceId, email: workspace.email };
  };

  const sendWebhook = async (page: Page, type: string, object: unknown) => {
    const payload = JSON.stringify({
      id: `evt_sim_${Math.random().toString(16).slice(2)}`,
      object: "event",
      type,
      api_version: "2025-11-17.clover",
      created: Math.floor(Date.now() / 1000),
      data: { object },
    });
    const header = signer.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret(),
    });
    const res = await page.request.post("/stripe/webhook/v1", {
      headers: {
        "stripe-signature": header,
        "content-type": "application/json",
      },
      data: payload,
    });
    return { status: res.status(), payload };
  };

  /** What the server, the database and the browser's source all say. */
  const access = async (page: Page, workspaceId: string) => {
    const res = await page.request.get(
      `/api/billing/features?workspaceId=${workspaceId}`,
    );
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      features: Record<string, { entitled: boolean; isOwner: boolean }>;
    };
    const { data: sql, error } = await db().rpc(
      "workspace_has_feature" as never,
      { ws: workspaceId, feature: "audit_export" } as never,
    );
    if (error) throw new Error(error.message);
    const { data: plan } = await db().rpc("workspace_effective_plan_id", {
      ws: workspaceId,
    });
    const { data: row } = await db()
      .from("workspace_subscriptions")
      .select("plan_id, status, provider_subscription_id")
      .eq("workspace_id", workspaceId)
      .single();
    return {
      plan: plan as string,
      api: body.features.audit_export?.entitled,
      sql: sql as unknown as boolean,
      row,
    };
  };

  const checkout = async (
    page: Page,
    workspaceId: string,
    planId: "essential" | "plus" | "max",
    startTrial = false,
  ) => {
    const res = await page.request.post("/api/billing/checkout", {
      data: { workspaceId, planId, billingInterval: "month", startTrial },
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status(), JSON.stringify(body)).toBe(200);
    const session = [...fake.sessions.values()].find(
      (s) =>
        (s.metadata as Record<string, string>).workspace_id === workspaceId &&
        s.status === "open",
    );
    expect(session, "a checkout session was created").toBeTruthy();
    return { body, sessionId: String(session!.id) };
  };

  const syncCheckout = (page: Page, workspaceId: string, sessionId: string) =>
    page.request.post("/api/billing/sync-checkout", {
      data: { workspaceId, sessionId },
    });

  const subscriptionsOf = (customerId: unknown) =>
    [...fake.subscriptions.values()].filter((s) => s.customer === customerId);

  test("checkout, upgrade to Plus and Max, downgrade and cancel give the expected plan; repeats add nothing", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const owner = await newOwner(browser);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });

    const { sessionId } = await checkout(
      owner.page,
      owner.workspaceId,
      "essential",
    );
    const subscription = fake.completeSession(sessionId);
    const session = fake.sessions.get(sessionId)!;

    // Stripe's callback and the browser's return both arrive, twice each.
    for (let i = 0; i < 2; i += 1) {
      expect(
        (await sendWebhook(owner.page, "checkout.session.completed", session))
          .status,
      ).toBe(200);
      expect(
        (await syncCheckout(owner.page, owner.workspaceId, sessionId)).status(),
      ).toBe(200);
    }
    expect(
      (
        await sendWebhook(
          owner.page,
          "customer.subscription.created",
          subscription,
        )
      ).status,
    ).toBe(200);
    const afterCheckout = await access(owner.page, owner.workspaceId);
    expect(afterCheckout).toMatchObject({
      plan: "essential",
      api: true,
      sql: true,
    });
    expect(afterCheckout.row?.provider_subscription_id).toBe(subscription.id);
    expect(subscriptionsOf(subscription.customer)).toHaveLength(1);
    const { count } = await db()
      .from("workspace_subscriptions")
      .select("workspace_id", { count: "exact", head: true })
      .eq("workspace_id", owner.workspaceId);
    expect(count).toBe(1);
    // Repeated callbacks send no repeated mail. (The app sends its
    // "subscription activated" mail only when the earlier row was not
    // active; a new workspace's Free row already is, so none may come.)
    const activated = await findMailpitMessages({
      to: owner.email,
      contentIncludes: "Essential (Monthly)",
    });
    console.log(
      `[fact] activation emails after 2 callbacks and 2 returns: ${activated.length}`,
    );
    expect(activated.length).toBeLessThanOrEqual(1);

    // A second checkout for the same plan restores, never duplicates.
    const again = await owner.page.request.post("/api/billing/checkout", {
      data: {
        workspaceId: owner.workspaceId,
        planId: "essential",
        billingInterval: "month",
      },
    });
    const againBody = (await again.json()) as Record<string, unknown>;
    expect(again.status(), JSON.stringify(againBody)).toBe(200);
    expect(againBody.url, "no second checkout page").toBeUndefined();
    expect(subscriptionsOf(subscription.customer)).toHaveLength(1);

    for (const planId of ["plus", "max", "essential"] as const) {
      const res = await owner.page.request.post("/api/billing/change-plan", {
        data: {
          workspaceId: owner.workspaceId,
          planId,
          billingInterval: "month",
        },
      });
      expect(res.status(), await res.text()).toBe(200);
      expect(await access(owner.page, owner.workspaceId)).toMatchObject({
        plan: planId,
        api: true,
        sql: true,
      });
    }
    expect(subscriptionsOf(subscription.customer)).toHaveLength(1);

    // Cancel: access stays until the period ends, then goes.
    const cancel = await owner.page.request.post("/api/billing/cancel", {
      data: { workspaceId: owner.workspaceId },
    });
    expect(cancel.status(), await cancel.text()).toBe(200);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "essential",
      api: true,
    });
    const ended = fake.setSubscription(String(subscription.id), {
      status: "canceled",
      canceled_at: Math.floor(Date.now() / 1000),
      period: {
        start: Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60,
        end: Math.floor(Date.now() / 1000) - 60,
      },
    });
    for (let i = 0; i < 2; i += 1) {
      expect(
        (await sendWebhook(owner.page, "customer.subscription.deleted", ended))
          .status,
      ).toBe(200);
    }
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });

    // Someone who does not own the workspace cannot change, cancel or sync it.
    const stranger = await newOwner(browser);
    for (const path of ["/api/billing/change-plan", "/api/billing/cancel"]) {
      const res = await stranger.page.request.post(path, {
        data: {
          workspaceId: owner.workspaceId,
          planId: "max",
          billingInterval: "month",
        },
      });
      expect(res.status(), path).toBe(403);
    }
    const foreign = await syncCheckout(
      stranger.page,
      owner.workspaceId,
      sessionId,
    );
    expect(foreign.status()).toBe(403);
    expect((await access(owner.page, owner.workspaceId)).plan).toBe("free");
  });

  test("a cancelled checkout, an abandoned one and a forged callback give no plan", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const owner = await newOwner(browser);
    const { sessionId } = await checkout(owner.page, owner.workspaceId, "plus");
    // The viewer pressed back: the session stays open with no subscription.
    const cancelled = await owner.page.goto(
      "/billing/checkout/canceled?state=cancelled",
    );
    expect(cancelled?.status()).toBe(200);
    const sync = await syncCheckout(owner.page, owner.workspaceId, sessionId);
    expect(sync.status()).toBe(400);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });

    // A checkout that never completed payment leaves an incomplete one.
    const second = await checkout(owner.page, owner.workspaceId, "max");
    const incomplete = fake.completeSession(second.sessionId, {
      status: "incomplete",
    });
    fake.sessions.get(second.sessionId)!.status = "expired";
    expect(
      (
        await syncCheckout(owner.page, owner.workspaceId, second.sessionId)
      ).status(),
    ).toBe(200);
    expect(
      (
        await sendWebhook(
          owner.page,
          "customer.subscription.created",
          incomplete,
        )
      ).status,
    ).toBe(200);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });

    // A callback that is not signed with the webhook secret changes nothing.
    const forged = await owner.page.request.post("/stripe/webhook/v1", {
      headers: {
        "stripe-signature": "t=1,v1=forged",
        "content-type": "application/json",
      },
      data: JSON.stringify({
        type: "customer.subscription.updated",
        data: { object: { ...incomplete, status: "active" } },
      }),
    });
    expect(forged.status()).toBe(400);
    expect((await access(owner.page, owner.workspaceId)).plan).toBe("free");
  });

  test("a trial that converts keeps export; one that ends stops export while the audit log stays", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    // Trial that converts.
    const converting = await newOwner(browser);
    const trial = await checkout(
      converting.page,
      converting.workspaceId,
      "essential",
      true,
    );
    const trialing = fake.completeSession(trial.sessionId);
    expect(trialing.status).toBe("trialing");
    expect(
      (
        await sendWebhook(
          converting.page,
          "checkout.session.completed",
          fake.sessions.get(trial.sessionId),
        )
      ).status,
    ).toBe(200);
    expect(await access(converting.page, converting.workspaceId)).toMatchObject(
      {
        plan: "essential",
        api: true,
        sql: true,
        row: { status: "trialing" },
      },
    );
    const now = Math.floor(Date.now() / 1000);
    const paid = fake.setSubscription(String(trialing.id), {
      status: "active",
      trial_end: now - 60,
      period: { start: now - 60, end: now + 30 * 24 * 60 * 60 },
    });
    expect(
      (
        await sendWebhook(
          converting.page,
          "customer.subscription.updated",
          paid,
        )
      ).status,
    ).toBe(200);
    expect(await access(converting.page, converting.workspaceId)).toMatchObject(
      {
        plan: "essential",
        api: true,
        sql: true,
        row: { status: "active" },
      },
    );

    // Trial that ends without payment.
    const ending = await newOwner(browser);
    const room = await insertDataRoom({
      workspaceId: ending.workspaceId,
      userId: (
        await db()
          .from("workspaces")
          .select("created_by")
          .eq("id", ending.workspaceId)
          .single()
      ).data!.created_by,
      name: "Trial room",
    });
    const trial2 = await checkout(
      ending.page,
      ending.workspaceId,
      "essential",
      true,
    );
    const trialing2 = fake.completeSession(trial2.sessionId);
    expect(
      (
        await syncCheckout(ending.page, ending.workspaceId, trial2.sessionId)
      ).status(),
    ).toBe(200);
    expect((await access(ending.page, ending.workspaceId)).api).toBe(true);

    // Time passes: the trial end is behind us before Stripe says anything.
    await db()
      .from("workspace_subscriptions")
      .update({ trial_ends_at: new Date(Date.now() - 60_000).toISOString() })
      .eq("workspace_id", ending.workspaceId);
    expect(await access(ending.page, ending.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });
    // Then Stripe ends it.
    const over = fake.setSubscription(String(trialing2.id), {
      status: "canceled",
      trial_end: Math.floor(Date.now() / 1000) - 60,
      canceled_at: Math.floor(Date.now() / 1000),
    });
    expect(
      (await sendWebhook(ending.page, "customer.subscription.deleted", over))
        .status,
    ).toBe(200);
    expect(await access(ending.page, ending.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });

    // Audit viewing, paging and filters are Core and stay. After a paid
    // plan ends the app asks the owner to pick a plan before going on (an
    // existing screen with no close button); "Start Free" is the Free path.
    await ending.page.goto(`/data-rooms/${room.id}/audit-log`);
    const managePlan = ending.page.getByRole("dialog", { name: "Manage Plan" });
    const list = ending.page.getByRole("list", { name: "Audit entries" });
    await expect(managePlan.or(list)).toBeVisible({ timeout: 30_000 });
    if (await managePlan.isVisible()) {
      console.log(
        "[fact] after the trial ended the owner had to choose a plan first (Manage Plan dialog)",
      );
      await managePlan.getByRole("button", { name: "Start Free" }).click();
      await expect(managePlan).toBeHidden({ timeout: 30_000 });
      expect(await access(ending.page, ending.workspaceId)).toMatchObject({
        plan: "free",
        api: false,
        sql: false,
      });
      await ending.page.goto(`/data-rooms/${room.id}/audit-log`);
    }
    await expect(
      ending.page.getByRole("list", { name: "Audit entries" }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      ending.page.getByText(/^Showing \d+ entr(y|ies)( · No older entries)?$/),
    ).toBeVisible();
    const filters = ending.page.getByRole("group", {
      name: "Filter audit entries",
    });
    await expect(filters).toBeVisible();
    await filters.getByRole("button", { name: /Action/ }).click();
    await ending.page.getByRole("checkbox").first().check();
    await ending.page.keyboard.press("Escape");
    await filters.getByRole("button", { name: "Clear filters" }).click();
    await expect(
      ending.page.getByText(/^Showing \d+ entr(y|ies)( · No older entries)?$/),
    ).toBeVisible();
  });

  test("the paid period is stored from the subscription item, and a late renewal message keeps access", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const DAY = 24 * 60 * 60;
    const owner = await newOwner(browser);
    const { sessionId } = await checkout(owner.page, owner.workspaceId, "plus");
    const subscription = fake.completeSession(sessionId);
    const subscriptionId = String(subscription.id);
    expect(
      (await syncCheckout(owner.page, owner.workspaceId, sessionId)).status(),
    ).toBe(200);

    /** The stored dates in Unix seconds. */
    const stored = async () => {
      const { data, error } = await db()
        .from("workspace_subscriptions")
        .select("*")
        .eq("workspace_id", owner.workspaceId)
        .single();
      if (error) throw new Error(error.message);
      const row = data as unknown as Record<string, string | null>;
      const seconds = (name: string) =>
        row[name] ? Date.parse(row[name]) / 1000 : null;
      return {
        start: seconds("current_period_started_at"),
        end: seconds("current_period_ends_at"),
        paidStart: seconds("paid_period_started_at"),
        paidEnd: seconds("paid_period_ends_at"),
      };
    };
    const now = Math.floor(Date.now() / 1000);
    const update = (object: unknown) =>
      sendWebhook(owner.page, "customer.subscription.updated", object);

    // The period ended two days ago and no renewal message has come: the
    // plan stays, in the app and in the database.
    const past = { start: now - 32 * DAY, end: now - 2 * DAY };
    fake.setSubscription(subscriptionId, { period: past });
    fake.payPeriod(subscriptionId);
    expect((await update(fake.subscriptions.get(subscriptionId))).status).toBe(
      200,
    );
    expect(await stored()).toEqual({
      start: past.start,
      end: past.end,
      paidStart: past.start,
      paidEnd: past.end,
    });
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "plus",
      api: true,
      sql: true,
    });

    // The new period is stored at once, but counts as paid only with its
    // invoice. The same payment message twice gives the same period.
    const next = { start: past.end, end: past.end + 30 * DAY };
    fake.setSubscription(subscriptionId, { period: next });
    expect((await update(fake.subscriptions.get(subscriptionId))).status).toBe(
      200,
    );
    expect(await stored()).toEqual({
      start: next.start,
      end: next.end,
      paidStart: past.start,
      paidEnd: past.end,
    });
    const invoice = fake.payPeriod(subscriptionId);
    for (let i = 0; i < 2; i += 1) {
      expect(
        (await sendWebhook(owner.page, "invoice.paid", invoice)).status,
      ).toBe(200);
      expect(await stored()).toEqual({
        start: next.start,
        end: next.end,
        paidStart: next.start,
        paidEnd: next.end,
      });
    }

    // Eight days after the stored end, the grace is over.
    await db()
      .from("workspace_subscriptions")
      .update({
        current_period_ends_at: new Date((now - 8 * DAY) * 1000).toISOString(),
      })
      .eq("workspace_id", owner.workspaceId);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      api: false,
      sql: false,
    });
  });

  test("an overdue payment leads to the billing portal, and Start Free ends the old subscription", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const owner = await newOwner(browser);
    const { sessionId } = await checkout(owner.page, owner.workspaceId, "plus");
    const subscription = fake.completeSession(sessionId);
    expect(
      (await syncCheckout(owner.page, owner.workspaceId, sessionId)).status(),
    ).toBe(200);
    const overdue = fake.setSubscription(String(subscription.id), {
      status: "past_due",
    });
    expect(
      (await sendWebhook(owner.page, "customer.subscription.updated", overdue))
        .status,
    ).toBe(200);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      row: { status: "past_due", provider_subscription_id: subscription.id },
    });

    // The plan window names the open payment, and "Reactivate" stays on it.
    const sessionsBefore = fake.sessions.size;
    await owner.page.goto("/settings?tab=subscription&planPicker=1");
    const managePlan = owner.page.getByRole("dialog", { name: "Manage Plan" });
    const pay = managePlan.getByRole("button", { name: "Pay open invoice" });
    await expect(pay).toBeVisible({ timeout: 30_000 });
    await managePlan.getByRole("button", { name: "Reactivate" }).click();
    await expect(pay).toBeFocused();
    expect(fake.sessions.size).toBe(sessionsBefore);
    expect(subscriptionsOf(subscription.customer)).toHaveLength(1);

    await owner.page.route("https://billing.stripe.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "Billing portal" }),
    );
    await pay.click();
    await owner.page.waitForURL("https://billing.stripe.test/**");

    // Start Free ends it at Stripe, and its last message changes nothing.
    await owner.page.goto("/settings?tab=subscription&planPicker=1");
    await managePlan.getByRole("button", { name: "Start Free" }).click();
    await expect(managePlan).toBeHidden({ timeout: 30_000 });
    expect(fake.subscriptions.get(String(subscription.id))?.status).toBe(
      "canceled",
    );
    expect(
      (
        await sendWebhook(
          owner.page,
          "customer.subscription.deleted",
          fake.subscriptions.get(String(subscription.id)),
        )
      ).status,
    ).toBe(200);
    expect(await access(owner.page, owner.workspaceId)).toMatchObject({
      plan: "free",
      row: {
        plan_id: "free",
        status: "active",
        provider_subscription_id: null,
      },
    });
  });
});
