import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";

import type Stripe from "stripe";

import {
  PRICE,
  startBillingHarness,
  WORKSPACE_ID,
  type BillingHarness,
} from "./helpers/billingHarness";

// The paid period of a subscription: read from the subscription item, stored
// with whether its invoice is paid, and kept right when messages come late,
// twice or in the wrong order. The database and Stripe are stand-ins; the
// billing code is the real one.

const DAY = 24 * 60 * 60;
const NOW = Math.floor(Date.now() / 1000);
const START = NOW - 10 * DAY;
const END = NOW + 20 * DAY;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

type Subscription = Record<string, unknown>;
type Invoice = {
  status: string;
  amount: number;
  start: number;
  end: number;
};

/** What the stand-in Stripe answers. */
const state: {
  subscription: Subscription;
  invoices: Invoice[] | "fails";
  asked: string[];
} = { subscription: {}, invoices: [], asked: [] };

const subscriptionWith = (more: Subscription = {}): Subscription => ({
  id: "sub_1",
  object: "subscription",
  customer: "cus_1",
  status: "active",
  created: START,
  cancel_at_period_end: false,
  metadata: { workspace_id: WORKSPACE_ID },
  items: {
    object: "list",
    data: [
      {
        id: "si_1",
        price: { id: PRICE.plusMonth },
        current_period_start: START,
        current_period_end: END,
      },
    ],
  },
  ...more,
});

let billing: BillingHarness;
let server: Server;
let sync: typeof import("../../src/modules/billing/server/subscriptionSync");
let status: typeof import("../../src/modules/billing/server/workspaceBillingStatus");
let process_: (type: string, object: unknown) => Promise<void>;
let env: Record<string, string | undefined>;

before(async () => {
  billing = await startBillingHarness();
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://stripe.test");
    state.asked.push(url.pathname);
    const send = (code: number, body: unknown) => {
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/v1/subscriptions/sub_1") {
      return send(200, state.subscription);
    }
    if (url.pathname === "/v1/invoices" && state.invoices !== "fails") {
      const data = state.invoices.map((invoice, index) => ({
        id: `in_${index}`,
        object: "invoice",
        status: invoice.status,
        lines: {
          data: [
            {
              amount: invoice.amount,
              period: { start: invoice.start, end: invoice.end },
            },
          ],
        },
      }));
      return send(200, { object: "list", data, has_more: false });
    }
    return send(400, { error: { message: "simulated failure" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.STRIPE_API_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  sync = await import("../../src/modules/billing/server/subscriptionSync");
  status =
    await import("../../src/modules/billing/server/workspaceBillingStatus");
  env = (await import("../../src/lib/env")).serverEnv as unknown as Record<
    string,
    string | undefined
  >;
  const { processStripeWebhookEvent } =
    await import("../../src/modules/billing/server/webhook");
  process_ = (type, object) =>
    processStripeWebhookEvent({
      id: "evt_1",
      object: "event",
      type,
      created: NOW,
      livemode: false,
      data: { object },
    } as unknown as Stripe.Event);
});
after(async () => {
  server.close();
  await billing.close();
});
beforeEach(() => {
  billing.reset();
  state.subscription = subscriptionWith();
  state.invoices = [{ status: "paid", amount: 1_990, start: START, end: END }];
  state.asked = [];
  env.BILLING_PERIOD_DATES = undefined;
});

const store = (fields: Record<string, unknown> = {}) =>
  billing.setRow({
    provider_customer_id: "cus_1",
    provider_subscription_id: "sub_1",
    ...fields,
  });
const row = () => billing.row() as Record<string, unknown>;
/** The same moment, however it is written. */
const at = (column: string) =>
  row()[column] ? iso(Date.parse(String(row()[column])) / 1000) : null;
const updated = () =>
  process_("customer.subscription.updated", { ...state.subscription });

test("the normal monthly price of all six plans", async () => {
  const { getMonthlyPriceCents } =
    await import("../../src/modules/billing/displayPrices");
  const cents = (["essential", "plus", "max"] as const).map((plan) => [
    getMonthlyPriceCents(plan, "month"),
    getMonthlyPriceCents(plan, "year"),
  ]);
  // Yearly plans: after the yearly discount of 30%, divided by 12.
  assert.deepEqual(cents, [
    [4_900, 3_430],
    [19_900, 13_930],
    [77_900, 54_530],
  ]);
});

test("a message stores the period of the subscription item and that it is paid", async () => {
  store();
  await updated();
  assert.equal(at("current_period_started_at"), iso(START));
  assert.equal(at("current_period_ends_at"), iso(END));
  assert.equal(row().period_from_item, true);
  assert.equal(at("paid_period_ends_at"), iso(END));
});

test("dates on the subscription itself, as older versions of Stripe send, still count", async () => {
  state.subscription = subscriptionWith({
    current_period_start: START,
    current_period_end: END,
    items: { data: [{ price: { id: PRICE.plusMonth } }] },
  });
  store();
  await updated();
  assert.equal(at("current_period_ends_at"), iso(END));
  assert.equal(row().period_from_item, false);
});

test("only a paid invoice for exactly this period makes it paid", async () => {
  for (const [label, invoices] of Object.entries({
    "no invoice": [],
    "an upgrade for the rest of the period": [
      { status: "paid", amount: 500, start: NOW, end: END },
    ],
    "a credit": [{ status: "paid", amount: -500, start: START, end: END }],
    "the period before": [
      { status: "paid", amount: 1_990, start: START - 30 * DAY, end: START },
    ],
    "an open invoice": [
      { status: "open", amount: 1_990, start: START, end: END },
    ],
    "Stripe does not answer": "fails" as const,
  })) {
    store();
    state.invoices = invoices;
    await updated();
    assert.equal(at("current_period_ends_at"), iso(END), label);
    assert.equal(at("paid_period_ends_at"), null, label);
  }
  // A period that costs nothing has a paid invoice of 0.
  store();
  state.invoices = [{ status: "paid", amount: 0, start: START, end: END }];
  await updated();
  assert.equal(at("paid_period_ends_at"), iso(END));
});

test("a period that was paid stays paid, and Stripe is not asked again", async () => {
  store();
  await updated();
  state.invoices = "fails";
  state.asked = [];
  await updated();
  await process_("invoice.payment_succeeded", {
    object: "invoice",
    parent: { subscription_details: { subscription: "sub_1" } },
  });
  assert.equal(at("paid_period_ends_at"), iso(END));
  assert.equal(state.asked.includes("/v1/invoices"), false);
});

test("an invoice names its subscription in the old and in the new place", async () => {
  const { readInvoiceSubscriptionId } =
    await import("../../src/modules/billing/server/billingPeriod");
  const read = (invoice: unknown) =>
    readInvoiceSubscriptionId(invoice as Stripe.Invoice);
  assert.equal(read({ subscription: "sub_old" }), "sub_old");
  assert.equal(read({ subscription: { id: "sub_open" } }), "sub_open");
  assert.equal(
    read({ parent: { subscription_details: { subscription: "sub_new" } } }),
    "sub_new",
  );
  assert.equal(read({ parent: null }), null);
});

test("a payment message without the old field renews the period", async () => {
  store({
    current_period_started_at: iso(START - 30 * DAY),
    current_period_ends_at: iso(START),
  });
  await process_("invoice.paid", {
    object: "invoice",
    parent: { subscription_details: { subscription: "sub_1" } },
  });
  assert.equal(at("current_period_ends_at"), iso(END));
  assert.equal(at("paid_period_ends_at"), iso(END));
});

test("a save with an older period never replaces a later one", async () => {
  store({
    current_period_started_at: iso(START),
    current_period_ends_at: iso(END),
  });
  const saved = await sync.upsertWorkspaceSubscription({
    workspace_id: WORKSPACE_ID,
    plan_id: "plus",
    billing_interval: "month",
    status: "active",
    provider: "stripe",
    provider_subscription_id: "sub_1",
    current_period_started_at: iso(START - 30 * DAY),
    current_period_ends_at: iso(START),
  } as Parameters<typeof sync.upsertWorkspaceSubscription>[0]);
  assert.equal(at("current_period_ends_at"), iso(END));
  assert.equal(saved?.current_period_ends_at, row().current_period_ends_at);
});

test("BILLING_PERIOD_DATES=off keeps the previous handling", async () => {
  env.BILLING_PERIOD_DATES = "off";
  store();
  await updated();
  assert.equal(at("current_period_ends_at"), null, "no date from the item");
  assert.equal(at("paid_period_ends_at"), null);
  assert.equal(state.asked.includes("/v1/invoices"), false);
  state.asked = [];
  await process_("invoice.paid", {
    object: "invoice",
    subscription: "sub_1",
  });
  assert.deepEqual(state.asked, [], "invoice.paid is a new message");
  const billingNow = await status.readWorkspaceBillingStatus(WORKSPACE_ID);
  assert.equal(billingNow?.paidActive, true);
  assert.equal(billingNow?.periodStartedAt, null);
  assert.deepEqual(state.asked, [], "and Stripe is not asked on demand");
});

test("the empty period of an existing customer is filled on demand, once", async () => {
  store();
  const answers = await Promise.all(
    [1, 2, 3].map(() => status.readWorkspaceBillingStatus(WORKSPACE_ID)),
  );
  assert.equal(
    state.asked.filter((path) => path === "/v1/subscriptions/sub_1").length,
    1,
    "of requests at the same moment one asks",
  );
  assert.ok(answers.every((answer) => answer?.paidActive));
  const known = await status.readWorkspaceBillingStatus(WORKSPACE_ID);
  assert.equal(known?.periodStartedAt, iso(START));
  assert.equal(known?.periodEndsAt, iso(END));
  assert.equal(known?.periodState, "current");
  assert.equal(known?.monthlyPriceCents, 19_900);
  assert.equal(state.asked.length, 2, "one subscription, one invoice list");
});

test("asking Stripe never takes access away, and waits 10 minutes after a failure", async () => {
  store();
  state.subscription = subscriptionWith({ status: "canceled" });
  const first = await status.readWorkspaceBillingStatus(WORKSPACE_ID);
  assert.equal(first?.paidActive, true);
  assert.equal(row().status, "active");
  state.asked = [];
  await status.readWorkspaceBillingStatus(WORKSPACE_ID);
  assert.deepEqual(state.asked, []);
  await status.readWorkspaceBillingStatus(
    WORKSPACE_ID,
    new Date(Date.now() + 11 * 60 * 1000),
  );
  assert.equal(state.asked.length, 1);
});

test("where a plan stands, at the edge of the 7 days and after its end", async () => {
  const at = async (fields: Record<string, unknown>, now: number) => {
    store({ period_checked_at: iso(now), ...fields });
    return status.readWorkspaceBillingStatus(WORKSPACE_ID, new Date(now * 1e3));
  };
  const period = {
    current_period_started_at: iso(START),
    current_period_ends_at: iso(END),
  };
  const late = await at(period, END + 7 * DAY - 1);
  assert.equal(late?.standing, "active");
  assert.equal(late?.periodState, "unknown", "no month without news");
  const over = await at(period, END + 7 * DAY);
  assert.equal(over?.standing, "late");
  assert.equal(over?.paidActive, false);
  const overdue = await at({ ...period, status: "past_due" }, NOW);
  assert.equal(overdue?.standing, "late");
  const ended = await at({ ...period, status: "canceled" }, NOW);
  assert.equal(ended?.standing, "ended");
  assert.equal(ended?.periodEndsAt, null);
  assert.equal(ended?.canPurchase, false);
  const trial = await at(
    { status: "trialing", trial_ends_at: iso(NOW + DAY) },
    NOW,
  );
  assert.equal(trial?.standing, "trial");
  assert.equal(trial?.paidActive, false);
  const free = await at({ plan_id: "free", provider: "manual" }, NOW);
  assert.equal(free?.standing, "none");
  assert.equal(free?.monthlyPriceCents, null);
});
