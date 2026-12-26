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

// The paid period of a subscription: read from the subscription item, started
// at the renewal, and kept right when messages come late, twice or in the
// wrong order. The first period after a trial also waits for its payment. The
// database and Stripe are stand-ins; the billing code is the real one.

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
  /** After discounts; the amount if not named. */
  total?: number;
  /** What is left to pay after the customer's credit; the total if not named. */
  due?: number;
  /** Why Stripe made it; a new period if not named. */
  reason?: string;
  created?: number;
};

/** What the stand-in Stripe answers. */
const state: {
  subscription: Subscription | "fails";
  invoices: Invoice[] | "fails";
  asked: string[];
} = { subscription: {}, invoices: [], asked: [] };
const SUBSCRIPTION = "/v1/subscriptions/sub_1";
const INVOICES = "/v1/invoices";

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
    if (url.pathname === SUBSCRIPTION && state.subscription !== "fails") {
      return send(200, state.subscription);
    }
    if (url.pathname === INVOICES && state.invoices !== "fails") {
      // Stripe itself leaves out what the app does not ask for.
      const wanted = url.searchParams.get("status");
      const since = Number(url.searchParams.get("created[gte]") ?? 0);
      const data = state.invoices
        .map((invoice, index) => ({
          id: `in_${index}`,
          object: "invoice",
          status: invoice.status,
          created: invoice.created ?? invoice.start,
          billing_reason: invoice.reason ?? "subscription_cycle",
          total: invoice.total ?? invoice.amount,
          amount_due:
            invoice.due ?? Math.max(0, invoice.total ?? invoice.amount),
          lines: {
            data: [
              {
                amount: invoice.amount,
                period: { start: invoice.start, end: invoice.end },
              },
            ],
          },
        }))
        .filter(
          (invoice) =>
            (!wanted || invoice.status === wanted) && invoice.created >= since,
        );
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
  process_("customer.subscription.updated", {
    ...(state.subscription as Subscription),
  });
const read = (now?: Date) =>
  status.readWorkspaceBillingStatus(WORKSPACE_ID, now);
/** The stored period ended two hours ago, and no message has come since. */
const OVER = NOW - 2 * 60 * 60;
const storeOver = () =>
  store({
    current_period_started_at: iso(OVER - 30 * DAY),
    current_period_ends_at: iso(OVER),
  });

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

test("a message stores the period of the subscription item, whatever its invoice says", async () => {
  store();
  state.invoices = [{ status: "draft", amount: 1_990, start: START, end: END }];
  await updated();
  assert.equal(at("current_period_started_at"), iso(START));
  assert.equal(at("current_period_ends_at"), iso(END));
  assert.equal(row().period_from_item, true);
  assert.equal(state.asked.includes(INVOICES), false);
  assert.equal((await read())?.periodState, "current");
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

test("an invoice names its subscription in the old and in the new place", async () => {
  const { readInvoiceSubscriptionId } =
    await import("../../src/modules/billing/server/billingPeriod");
  const idOf = (invoice: unknown) =>
    readInvoiceSubscriptionId(invoice as Stripe.Invoice);
  assert.equal(idOf({ subscription: "sub_old" }), "sub_old");
  assert.equal(idOf({ subscription: { id: "sub_open" } }), "sub_open");
  assert.equal(
    idOf({ parent: { subscription_details: { subscription: "sub_new" } } }),
    "sub_new",
  );
  assert.equal(idOf({ parent: null }), null);
});

test("a payment message without the old field renews the period", async () => {
  storeOver();
  await process_("invoice.paid", {
    object: "invoice",
    parent: { subscription_details: { subscription: "sub_1" } },
  });
  assert.equal(at("current_period_ends_at"), iso(END));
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
  state.asked = [];
  await process_("invoice.paid", {
    object: "invoice",
    subscription: "sub_1",
  });
  assert.deepEqual(state.asked, [], "invoice.paid is a new message");
  const billingNow = await status.readWorkspaceBillingStatus(WORKSPACE_ID);
  assert.equal(billingNow?.paidActive, true);
  assert.equal(billingNow?.periodStartedAt, null);
  assert.equal(billingNow?.periodState, "none");
  assert.deepEqual(state.asked, [], "and Stripe is not asked on demand");
});

test("the empty period of an existing customer is filled on demand, and then Stripe is left alone", async () => {
  store();
  const known = await read();
  assert.equal(known?.periodStartedAt, iso(START));
  assert.equal(known?.periodEndsAt, iso(END));
  assert.equal(known?.periodState, "current");
  assert.equal(known?.monthlyPriceCents, 19_900);
  assert.equal(at("current_period_ends_at"), iso(END));
  await read();
  assert.deepEqual(state.asked, [SUBSCRIPTION], "one question in all");
});

test("a renewal whose message is late: everybody who asks at that moment gets the new month", async () => {
  storeOver();
  // Stripe collects the money about an hour later.
  state.invoices = [{ status: "draft", amount: 1_990, start: START, end: END }];
  for (const answer of await Promise.all([read(), read(), read()])) {
    assert.equal(answer?.periodState, "current");
    assert.equal(answer?.periodStartedAt, iso(START));
    assert.equal(answer?.firstPaymentDue, false);
  }
  assert.equal(
    state.asked.includes(INVOICES),
    false,
    "a renewal does not look at invoices",
  );
});

test("one failed question to Stripe: not known, and the next try asks again at once", async () => {
  storeOver();
  const real = state.subscription;
  state.subscription = "fails";
  const failed = await read();
  assert.equal(failed?.periodState, "unknown");
  assert.equal(failed?.paidActive, true, "the plan keeps its access");
  state.subscription = real;
  assert.equal((await read())?.periodState, "current");
  // Stripe itself has not begun the new period yet.
  storeOver();
  state.subscription = subscriptionWith({
    items: {
      data: [
        {
          id: "si_1",
          price: { id: PRICE.plusMonth },
          current_period_start: OVER - 30 * DAY,
          current_period_end: OVER,
        },
      ],
    },
  });
  assert.equal((await read())?.periodState, "unknown");
});

test("a plan that does not run at Stripe any more is late for the add-on at once, and its stored plan ends only with the message", async () => {
  for (const now of ["past_due", "unpaid", "canceled"]) {
    storeOver();
    state.subscription = subscriptionWith({ status: now });
    const answer = await read();
    assert.equal(answer?.standing, "late", now);
    assert.equal(answer?.paidActive, false, now);
    assert.equal(answer?.canPurchase, false, now);
    assert.equal(answer?.periodState, "none", now);
    // Everything else in the app goes by the row.
    assert.equal(row().status, "active", now);
    assert.equal(at("current_period_ends_at"), iso(OVER), now);
  }
  await updated();
  assert.equal(row().status, "canceled");
  assert.equal((await read())?.periodState, "none");
});

test("without the wish to ask, only the database is read", async () => {
  storeOver();
  const quiet = await status.readWorkspaceBillingStatus(
    WORKSPACE_ID,
    undefined,
    { askStripe: false },
  );
  assert.equal(quiet?.periodState, "unknown");
  assert.deepEqual(state.asked, []);
});

/** The trial ended half an hour ago, and Stripe calls the plan active. */
const HOUR = 60 * 60;
const TRIAL_END = NOW - HOUR / 2;
const FIRST_END = TRIAL_END + 30 * DAY;
const afterTrial = (fields: Record<string, unknown> = {}) =>
  store({
    plan_id: "essential",
    trial_started_at: iso(TRIAL_END - 7 * DAY),
    trial_ends_at: iso(TRIAL_END),
    current_period_started_at: iso(TRIAL_END),
    current_period_ends_at: iso(FIRST_END),
    ...fields,
  });
/** The trial's own invoice: paid, of 0, with the dates of the trial. */
const TRIAL_INVOICE = {
  status: "paid",
  amount: 0,
  start: TRIAL_END - 7 * DAY,
  end: TRIAL_END,
  created: TRIAL_END - 7 * DAY,
};
const first = (more: Partial<Invoice> = {}): Invoice => ({
  status: "paid",
  amount: 4_900,
  start: TRIAL_END,
  end: FIRST_END,
  ...more,
});
/** The invoice of a change of plan, so many seconds after the trial. */
const change = (seconds: number, more: Partial<Invoice>): Invoice =>
  first({
    reason: "subscription_update",
    start: TRIAL_END + seconds,
    created: TRIAL_END + seconds,
    ...more,
  });
/** The first invoice of a yearly plan, which nobody has paid. */
const UNPAID_YEAR = first({
  status: "draft",
  amount: 41_160,
  end: TRIAL_END + 365 * DAY,
});

test("after a trial, nothing but a payment, or a first period that is free, opens AI", async () => {
  for (const [label, invoices] of Object.entries({
    "no invoice yet": [TRIAL_INVOICE],
    "not collected yet": [TRIAL_INVOICE, first({ status: "draft" })],
    "the payment failed, or there is no card": [
      TRIAL_INVOICE,
      first({ status: "open" }),
    ],
    "a credit after a change of plan": [
      TRIAL_INVOICE,
      change(600, { total: -3_000 }),
    ],
    // No card: from the unpaid year to a month, whose credit covers Plus.
    ...Object.fromEntries(
      [10, 59, 90, 1_200].map((seconds) => [
        `a change covered by unpaid credit after ${seconds} seconds`,
        [
          TRIAL_INVOICE,
          UNPAID_YEAR,
          change(5, { total: -36_260 }),
          change(seconds, { amount: 19_900, total: 15_000, due: 0 }),
        ],
      ]),
    ),
    // To a month and back to the year: a few cents, which Stripe marks as paid
    // and does not collect.
    "a few cents after going back to the year": [
      TRIAL_INVOICE,
      UNPAID_YEAR,
      change(5, { total: -36_260 }),
      change(1_700, { amount: 41_160, total: 36_264, due: 4 }),
    ],
    "49 cents": [TRIAL_INVOICE, change(30, { total: 49 })],
    "a new period that is not the first one": [
      TRIAL_INVOICE,
      first({ total: 0, start: TRIAL_END + 600, created: TRIAL_END + 600 }),
    ],
    "Stripe does not answer": "fails" as const,
  })) {
    afterTrial();
    state.invoices = invoices;
    state.asked = [];
    for (let i = 0; i < 2; i += 1) {
      const answer = await read();
      assert.equal(answer?.firstPaymentDue, true, label);
      assert.equal(answer?.canPurchase, false, label);
      assert.equal(answer?.paidActive, true, `${label}: the plan itself runs`);
      assert.equal(answer?.periodState, "current", label);
    }
    assert.equal(at("first_payment_at"), null, label);
    assert.deepEqual(state.asked, [INVOICES, INVOICES], "asked on each try");
  }
});

test("the first payment is remembered, also after Stripe goes away", async () => {
  for (const [label, invoice] of Object.entries({
    paid: first(),
    "free by a discount": first({ total: 0 }),
    "covered by the customer's own credit": first({ due: 0 }),
    "covered but for a few cents": first({ due: 30 }),
    "a year": first({ amount: 41_160, end: TRIAL_END + 365 * DAY }),
    // The first monthly invoice is still a draft when they switch and pay.
    "a year chosen in the first hour": change(1_200, {
      amount: 41_160,
      total: 36_260,
      end: TRIAL_END + 1_200 + 365 * DAY,
    }),
    "Max chosen in the first hour": change(1_200, {
      amount: 77_800,
      total: 72_900,
    }),
    "50 cents, the least Stripe collects": change(1_200, { due: 50 }),
  })) {
    afterTrial();
    state.invoices = [TRIAL_INVOICE, first({ status: "draft" }), invoice];
    state.asked = [];
    assert.equal((await read())?.firstPaymentDue, false, label);
    assert.ok(row().first_payment_at, label);
    state.invoices = "fails";
    assert.equal((await read())?.firstPaymentDue, false, label);
    assert.deepEqual(state.asked, [INVOICES], `${label}: asked once`);
  }
});

test("a renewal after a trial does not ask for a payment, and a new trial does", async () => {
  // 27 days is shorter than every month.
  const start = TRIAL_END - 28 * DAY;
  afterTrial({ trial_ends_at: iso(start) });
  state.invoices = "fails";
  assert.equal((await read())?.firstPaymentDue, false);
  assert.deepEqual(state.asked, []);
  // A payment from before this trial is not its first payment.
  afterTrial({ first_payment_at: iso(TRIAL_END - 100 * DAY) });
  assert.equal((await read())?.firstPaymentDue, true);
  // Somebody who never had a trial has paid at the checkout.
  store({
    current_period_started_at: iso(START),
    current_period_ends_at: iso(END),
  });
  assert.equal((await read())?.firstPaymentDue, false);
});

test("the end of a trial whose message is late waits for the payment too, also with BILLING_PERIOD_DATES=off", async () => {
  state.subscription = subscriptionWith({
    trial_start: TRIAL_END - 7 * DAY,
    trial_end: TRIAL_END,
    items: {
      data: [
        {
          id: "si_1",
          price: { id: PRICE.essentialMonth },
          current_period_start: TRIAL_END,
          current_period_end: FIRST_END,
        },
      ],
    },
  });
  state.invoices = [TRIAL_INVOICE, first({ status: "draft" })];
  afterTrial({
    current_period_started_at: iso(TRIAL_END - 7 * DAY),
    current_period_ends_at: iso(TRIAL_END),
  });
  const waiting = await read();
  assert.equal(waiting?.periodState, "current");
  assert.equal(waiting?.firstPaymentDue, true);

  env.BILLING_PERIOD_DATES = "off";
  afterTrial({ current_period_started_at: null, current_period_ends_at: null });
  assert.equal((await read())?.firstPaymentDue, true);
  state.invoices = [TRIAL_INVOICE, first()];
  assert.equal((await read())?.firstPaymentDue, false);
});

test("where a plan stands, at the edge of the 7 days and after its end", async () => {
  const at = async (fields: Record<string, unknown>, now: number) => {
    store(fields);
    state.subscription = "fails";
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
