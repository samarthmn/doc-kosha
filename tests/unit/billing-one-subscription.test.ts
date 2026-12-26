import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import type Stripe from "stripe";

import {
  callRoute,
  OWNER,
  PRICE,
  startBillingHarness,
  WORKSPACE_ID,
  type BillingHarness,
} from "./helpers/billingHarness";

// A workspace has one subscription at Stripe. Checkout never adds a second one
// while a payment is open, messages about a replaced subscription leave the
// workspace alone, and the Free plan starts only after the old subscription
// ended.

const DAY = 24 * 60 * 60;
const NOW = Math.floor(Date.now() / 1000);

let billing: BillingHarness;
let checkout: (body: Record<string, unknown>) => ReturnType<typeof callRoute>;
let startPlan: typeof checkout;
let syncCheckout: typeof checkout;
let openPortal: typeof checkout;
let processEvent: (type: string, object: unknown) => Promise<void>;

before(async () => {
  billing = await startBillingHarness();
  const routes = {
    checkout: await import("../../src/app/api/billing/checkout/route"),
    plan: await import("../../src/app/api/settings/subscription/route"),
    sync: await import("../../src/app/api/billing/sync-checkout/route"),
    portal: await import("../../src/app/api/billing/portal/route"),
  };
  const { processStripeWebhookEvent } =
    await import("../../src/modules/billing/server/webhook");
  const base = { workspaceId: WORKSPACE_ID, billingInterval: "month" };
  checkout = (body) =>
    callRoute(routes.checkout.POST, { ...base, planId: "plus", ...body });
  startPlan = (body) =>
    callRoute(routes.plan.POST, { ...base, planId: "free", ...body });
  syncCheckout = (body) => callRoute(routes.sync.POST, { ...base, ...body });
  openPortal = (body) => callRoute(routes.portal.POST, { ...base, ...body });
  processEvent = (type, object) =>
    processStripeWebhookEvent({
      id: "evt_test",
      object: "event",
      type,
      created: NOW,
      livemode: false,
      data: { object: structuredClone(object) },
    } as unknown as Stripe.Event);
});
after(() => billing.close());
beforeEach(() => billing.reset());

const addCustomer = () =>
  String(billing.stripe.addCustomer({ email: OWNER.email, name: "Acme" }).id);

const addSubscription = (
  customer: string,
  status: string,
  options: { created?: number; priceId?: string; workspaceId?: string } = {},
) =>
  billing.stripe.addSubscription({
    customer,
    status,
    priceId: options.priceId ?? PRICE.plusMonth,
    created: options.created ?? NOW - 40 * DAY,
    metadata: { workspace_id: options.workspaceId ?? WORKSPACE_ID },
  });

/** The workspace uses this subscription. */
const store = (
  subscription: Record<string, unknown>,
  fields: Record<string, unknown> = {},
) =>
  billing.setRow({
    provider_customer_id: subscription.customer,
    provider_subscription_id: subscription.id,
    status: subscription.status,
    ...fields,
  });

const storeFree = (fields: Record<string, unknown> = {}) =>
  billing.setRow({
    plan_id: "free",
    provider: "manual",
    status: "active",
    ...fields,
  });

const openSessions = () =>
  [...billing.stripe.sessions.values()].filter((s) => s.status === "open");

const unfinishedSubscriptions = () =>
  [...billing.stripe.subscriptions.values()].filter(
    (s) => s.status !== "canceled" && s.status !== "incomplete_expired",
  );

// Checkout

for (const status of ["past_due", "unpaid", "incomplete", "paused"]) {
  test(`checkout asks for the open payment while the subscription is ${status}`, async () => {
    const customer = addCustomer();
    store(addSubscription(customer, status), { status: "past_due" });

    for (const choice of [
      { planId: "plus" },
      { planId: "max" },
      { planId: "plus", billingInterval: "year" },
    ]) {
      const answer = await checkout(choice);
      assert.equal(answer.status, 409, JSON.stringify(answer.body));
      assert.equal(answer.body.code, "SUBSCRIPTION_PAYMENT_OVERDUE");
      assert.equal(answer.body.url, undefined);
    }
    assert.equal(billing.stripe.sessions.size, 0);

    const portal = await openPortal({});
    assert.equal(portal.status, 200);
    assert.match(String(portal.body.url), /^https:\/\/billing\.stripe\.test/);
  });
}

test("checkout finds an open payment that only Stripe knows about, and the portal opens for it", async () => {
  addSubscription(addCustomer(), "past_due");
  billing.setRow(null);

  const answer = await checkout({});
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, "SUBSCRIPTION_PAYMENT_OVERDUE");
  assert.equal(billing.stripe.sessions.size, 0);
  assert.equal((await openPortal({})).status, 200);
});

test("checkout finds the stored subscription when it belongs to another customer", async () => {
  addCustomer();
  const other = String(
    billing.stripe.addCustomer({ email: "billing@example.test" }).id,
  );
  store(addSubscription(other, "past_due"), { provider_customer_id: null });

  const answer = await checkout({});
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, "SUBSCRIPTION_PAYMENT_OVERDUE");
});

test("checkout starts normally once the old subscription ended at Stripe", async () => {
  for (const status of ["canceled", "incomplete_expired"]) {
    billing.reset();
    store(addSubscription(addCustomer(), status), { status: "past_due" });
    const answer = await checkout({});
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.match(String(answer.body.url), /^https:\/\/checkout\.stripe\.test/);
  }
});

test("checkout starts normally when Stripe no longer knows the stored subscription", async () => {
  billing.setRow({
    provider_customer_id: addCustomer(),
    provider_subscription_id: "sub_unknown",
    status: "past_due",
  });
  assert.equal((await checkout({})).status, 200);
});

test("checkout restores a paid subscription next to an overdue one", async () => {
  const customer = addCustomer();
  store(addSubscription(customer, "past_due"));
  const paid = addSubscription(customer, "active", { created: NOW });

  const answer = await checkout({});
  assert.equal(answer.status, 200);
  assert.equal(answer.body.subscriptionRestored, true);
  assert.equal(billing.row()?.provider_subscription_id, paid.id);
  assert.equal(billing.row()?.status, "active");
});

test("checkout does not start when Stripe cannot say which subscriptions exist", async () => {
  billing.setRow({
    provider_customer_id: addCustomer(),
    provider_subscription_id: "sub_unknown",
  });
  billing.stripe.failNext("GET", "/v1/subscriptions/");
  assert.equal((await checkout({})).status, 500);
  assert.equal(billing.stripe.sessions.size, 0);
});

test("a second tab closes the checkout page of the first", async () => {
  storeFree();
  const first = await checkout({ planId: "plus" });
  const second = await checkout({ planId: "max" });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(
    openSessions().map((s) => s.url),
    [second.body.url],
  );
});

test("two checkouts at the same moment leave one page that can be paid", async () => {
  billing.setRow({ provider_customer_id: addCustomer(), status: "canceled" });
  const answers = await Promise.all([
    checkout({ planId: "plus" }),
    checkout({ planId: "max" }),
  ]);
  const started = answers.filter((a) => a.status === 200);
  const refused = answers.filter((a) => a.status !== 200);
  assert.equal(openSessions().length, 1);
  assert.equal(started.length, 1);
  assert.equal(started[0].body.url, openSessions()[0].url);
  assert.equal(refused[0].status, 409);
  assert.equal(refused[0].body.code, "CHECKOUT_ALREADY_OPEN");
});

test("a checkout paid in the first tab is found by the second", async () => {
  storeFree();
  await checkout({ planId: "plus" });
  const [session] = openSessions();
  // The payment goes through just before the second tab closes the page.
  billing.stripe.beforeNext("POST", "/v1/checkout/sessions/", () => {
    billing.stripe.completeSession(String(session.id));
  });
  const second = await checkout({ planId: "plus" });
  assert.equal(second.status, 200);
  assert.equal(second.body.subscriptionRestored, true);
  assert.equal(unfinishedSubscriptions().length, 1);
  assert.equal(openSessions().length, 0);
});

test("a one-time payment page stays open when a plan checkout starts", async () => {
  const customer = addCustomer();
  billing.setRow({ provider_customer_id: customer, status: "canceled" });
  billing.stripe.sessions.set("cs_test_one_time", {
    id: "cs_test_one_time",
    object: "checkout.session",
    mode: "payment",
    status: "open",
    customer,
    created: NOW + DAY,
  });
  assert.equal((await checkout({})).status, 200);
  assert.equal(billing.stripe.sessions.get("cs_test_one_time")?.status, "open");
});

test("a trial start asks for the open payment instead of leaving it behind", async () => {
  const old = addSubscription(addCustomer(), "past_due");
  store(old);
  const answer = await startPlan({ planId: "essential", startTrial: true });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, "SUBSCRIPTION_PAYMENT_OVERDUE");
  assert.equal(billing.row()?.provider_subscription_id, old.id);
});

test("a first trial starts as before", async () => {
  billing.setRow(null);
  const answer = await startPlan({ planId: "essential", startTrial: true });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(billing.row()?.status, "trialing");
});

// Webhook

test("a change or the end of a replaced subscription leaves the workspace alone", async () => {
  const customer = addCustomer();
  const old = addSubscription(customer, "past_due");
  const current = addSubscription(customer, "active", {
    created: NOW,
    priceId: PRICE.essentialMonth,
  });
  store(current, { plan_id: "essential" });
  const before = { ...billing.row() };

  for (const [status, type] of [
    ["past_due", "customer.subscription.updated"],
    ["unpaid", "customer.subscription.updated"],
    ["incomplete", "customer.subscription.created"],
    ["paused", "customer.subscription.updated"],
    ["canceled", "customer.subscription.deleted"],
  ]) {
    billing.stripe.setSubscription(String(old.id), { status });
    await processEvent(type, old);
    await processEvent(type, old);
    assert.deepEqual(billing.row(), before, `${type} ${status}`);
  }
  for (const type of ["invoice.payment_failed", "invoice.payment_succeeded"]) {
    await processEvent(type, { id: "in_old", subscription: old.id });
    assert.deepEqual(billing.row(), before, type);
  }
  assert.deepEqual(billing.database.emails, []);
});

test("a Free workspace is not closed by an old unpaid subscription", async () => {
  const old = addSubscription(addCustomer(), "past_due");
  storeFree();
  const before = { ...billing.row() };
  for (const status of ["past_due", "incomplete", "canceled"]) {
    billing.stripe.setSubscription(String(old.id), { status });
    await processEvent("customer.subscription.updated", old);
    assert.deepEqual(billing.row(), before, status);
  }
});

test("a new purchase with a new id replaces the ended, overdue or Free plan", async () => {
  for (const status of ["active", "trialing"]) {
    for (const previous of ["canceled", "past_due", "free"]) {
      billing.reset();
      const customer = addCustomer();
      if (previous === "free") storeFree();
      else store(addSubscription(customer, previous));
      const bought = addSubscription(customer, status, { created: NOW });
      await processEvent("customer.subscription.created", bought);
      await processEvent("checkout.session.completed", {
        id: "cs_test_1",
        subscription: bought.id,
      });
      assert.equal(billing.row()?.provider_subscription_id, bought.id);
      assert.equal(billing.row()?.status, status);
      assert.equal(billing.row()?.plan_id, "plus");
    }
  }
});

test("a purchase is stored for a workspace without a subscription row", async () => {
  const bought = addSubscription(addCustomer(), "active");
  await processEvent("customer.subscription.created", bought);
  assert.equal(billing.row()?.provider_subscription_id, bought.id);
});

test("the stored subscription still follows Stripe", async () => {
  const subscription = addSubscription(addCustomer(), "active");
  store(subscription);
  for (const [status, stored] of [
    ["past_due", "past_due"],
    ["active", "active"],
    ["unpaid", "past_due"],
    ["canceled", "canceled"],
  ]) {
    billing.stripe.setSubscription(String(subscription.id), { status });
    await processEvent("customer.subscription.updated", subscription);
    assert.equal(billing.row()?.status, stored);
  }
});

test("a failed payment of the stored subscription is saved and emailed", async () => {
  const subscription = addSubscription(addCustomer(), "past_due");
  store(subscription, { status: "active" });
  await processEvent("invoice.payment_failed", {
    id: "in_1",
    subscription: subscription.id,
  });
  assert.equal(billing.row()?.status, "past_due");
  assert.deepEqual(billing.database.emails, ["payment-failed"]);
});

test("of two paid subscriptions the newer one counts, in any order of messages", async () => {
  const customer = addCustomer();
  const older = addSubscription(customer, "active");
  const newer = addSubscription(customer, "active", {
    created: NOW,
    priceId: PRICE.essentialMonth,
  });
  store(newer, { plan_id: "essential" });
  await processEvent("customer.subscription.updated", older);
  assert.equal(billing.row()?.provider_subscription_id, newer.id);

  store(older);
  await processEvent("customer.subscription.created", newer);
  assert.equal(billing.row()?.provider_subscription_id, newer.id);
});

test("a late message is read as what Stripe says now", async () => {
  const customer = addCustomer();
  const subscription = addSubscription(customer, "canceled");
  const late = { ...subscription, status: "active" };

  // The workspace moved to Free; the subscription ended meanwhile.
  storeFree();
  await processEvent("customer.subscription.updated", late);
  assert.equal(billing.row()?.plan_id, "free");

  // The stored subscription ended; an earlier update arrives after that.
  store(subscription);
  await processEvent("customer.subscription.updated", late);
  assert.equal(billing.row()?.status, "canceled");
});

test("a late message does not undo a change saved while it was handled", async () => {
  const customer = addCustomer();
  const old = addSubscription(customer, "canceled");
  const bought = addSubscription(customer, "active", { created: NOW });
  store(old, { status: "past_due" });
  billing.database.beforeNextWrite = () =>
    store(bought, { updated_at: new Date().toISOString() });
  await processEvent("customer.subscription.deleted", old);
  assert.equal(billing.row()?.provider_subscription_id, bought.id);
  assert.equal(billing.row()?.status, "active");
});

test("the billing period of an event is kept", async () => {
  const subscription = addSubscription(addCustomer(), "active");
  store(subscription);
  const end = NOW + 20 * DAY;
  // Newer Stripe API versions keep the period on the item only.
  const items = structuredClone(subscription.items) as {
    data: Record<string, unknown>[];
  };
  items.data[0].current_period_start = end - 30 * DAY;
  items.data[0].current_period_end = end;
  billing.stripe.setSubscription(String(subscription.id), {
    items,
    current_period_start: undefined,
    current_period_end: undefined,
  });
  await processEvent("customer.subscription.updated", {
    ...subscription,
    current_period_start: NOW - 60 * DAY,
    current_period_end: NOW - 30 * DAY,
  });
  assert.equal(
    billing.row()?.current_period_ends_at,
    new Date(end * 1000).toISOString(),
  );
});

test("a message is retried by Stripe when Stripe itself cannot be read", async () => {
  const subscription = addSubscription(addCustomer(), "canceled");
  store(subscription, { status: "active" });
  billing.stripe.failNext("GET", "/v1/subscriptions/");
  await assert.rejects(
    processEvent("customer.subscription.deleted", subscription),
  );
  assert.equal(billing.row()?.status, "active");
});

test("opening an old checkout page again does not replace the current subscription", async () => {
  const customer = addCustomer();
  const old = addSubscription(customer, "canceled");
  const current = addSubscription(customer, "active", { created: NOW });
  store(current);
  billing.stripe.sessions.set("cs_test_old", {
    id: "cs_test_old",
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    subscription: old.id,
    metadata: { workspace_id: WORKSPACE_ID },
  });
  const answer = await syncCheckout({ sessionId: "cs_test_old" });
  assert.equal(answer.status, 200);
  assert.equal(billing.row()?.provider_subscription_id, current.id);
  assert.equal(billing.row()?.status, "active");
});

// Start Free

test("Start Free ends every unpaid subscription of the workspace first", async () => {
  const customer = addCustomer();
  store(addSubscription(customer, "past_due"));
  addSubscription(customer, "unpaid");
  const elsewhere = addSubscription(customer, "past_due", {
    workspaceId: "00000000-0000-4000-8000-0000000000cc",
  });

  const answer = await startPlan({});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(unfinishedSubscriptions(), [elsewhere]);
  assert.equal(billing.row()?.plan_id, "free");
  assert.equal(billing.row()?.status, "active");
  assert.equal(billing.row()?.provider_subscription_id, null);
});

test("Start Free works when the subscription already ended at Stripe", async () => {
  for (const status of ["canceled", "incomplete_expired", "unknown"]) {
    billing.reset();
    const subscription = addSubscription(addCustomer(), status);
    store(subscription, { status: "past_due" });
    if (status === "unknown") billing.stripe.subscriptions.clear();
    const answer = await startPlan({});
    assert.equal(answer.status, 200, `${status} ${JSON.stringify(answer)}`);
    assert.equal(billing.row()?.plan_id, "free");
  }
});

test("Start Free works when the subscription ends while it is cancelled", async () => {
  const subscription = addSubscription(addCustomer(), "past_due");
  store(subscription);
  billing.stripe.beforeNext("DELETE", "/v1/subscriptions/", () => {
    subscription.status = "canceled";
  });
  assert.equal((await startPlan({})).status, 200);
});

test("Start Free changes nothing when Stripe cannot cancel", async () => {
  for (const [method, path] of [
    ["GET", "/v1/subscriptions"],
    ["DELETE", "/v1/subscriptions/"],
  ]) {
    billing.reset();
    const subscription = addSubscription(addCustomer(), "past_due");
    store(subscription);
    billing.stripe.failNext(method, path);
    const answer = await startPlan({});
    assert.equal(answer.status, 502);
    assert.equal(answer.body.code, "SUBSCRIPTION_CANCEL_FAILED");
    assert.equal(billing.row()?.plan_id, "plus");
    assert.equal(billing.row()?.provider_subscription_id, subscription.id);
    // Trying again finishes the change.
    assert.equal((await startPlan({})).status, 200);
    assert.equal(unfinishedSubscriptions().length, 0);
  }
});

test("Start Free can be repeated when saving the plan failed", async () => {
  store(addSubscription(addCustomer(), "past_due"));
  billing.database.failNextWrite = true;
  assert.equal((await startPlan({})).status, 500);
  assert.equal((await startPlan({})).status, 200);
  assert.equal(billing.row()?.plan_id, "free");
});

test("Start Free does not cancel a subscription that is paid at Stripe", async () => {
  const subscription = addSubscription(addCustomer(), "active");
  store(subscription, { status: "past_due" });
  const answer = await startPlan({});
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, "SUBSCRIPTION_ACTIVE");
  assert.equal(subscription.status, "active");
  assert.equal(billing.row()?.provider_subscription_id, subscription.id);
});

test("Start Free on a workspace without billing does not contact Stripe", async () => {
  billing.setRow(null);
  assert.equal((await startPlan({})).status, 200);
  assert.deepEqual(billing.stripe.calls, []);
});
