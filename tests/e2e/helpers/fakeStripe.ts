import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// A simulated Stripe API for local billing tests (Sprint 3, task 7).
//
// The app sends Stripe calls here only when STRIPE_MODE=local,
// NEXT_PUBLIC_APP_ENV=local and STRIPE_API_BASE_URL points at this server
// (src/modules/billing/server/stripeClient.ts). It keeps customers,
// subscriptions and checkout sessions in memory and answers the calls the
// billing routes make. Nothing here reaches Stripe.

type Obj = Record<string, unknown>;

/** Parses Stripe's form encoding: a[b][0][c]=v. */
const parseForm = (text: string): Obj => {
  const out: Obj = {};
  for (const pair of text.split("&")) {
    if (!pair) continue;
    const [rawKey, rawValue = ""] = pair.split("=");
    const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    const value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    const parts = key.split(/\[|\]\[|\]/).filter((part) => part !== "");
    let node: Obj = out;
    parts.forEach((part, index) => {
      if (index === parts.length - 1) {
        node[part] = value;
        return;
      }
      if (typeof node[part] !== "object" || node[part] === null) {
        node[part] = {};
      }
      node = node[part] as Obj;
    });
  }
  return out;
};

const id = (prefix: string) => `${prefix}_sim${randomBytes(9).toString("hex")}`;
const now = () => Math.floor(Date.now() / 1000);
const DAY = 24 * 60 * 60;

export type PriceMap = Record<
  string,
  { plan: string; interval: "month" | "year" }
>;

export type FakeStripe = {
  url: string;
  customers: Map<string, Obj>;
  subscriptions: Map<string, Obj>;
  sessions: Map<string, Obj>;
  calls: { method: string; path: string }[];
  /** Adds a customer, as an earlier checkout would have. */
  addCustomer: (fields: Obj) => Obj;
  /** Adds a subscription in any state. */
  addSubscription: (fields: {
    customer: string;
    priceId: string;
    metadata: Obj;
    status: string;
    created?: number;
  }) => Obj;
  /** The next call with this method and path prefix answers a server error. */
  failNext: (method: string, pathPrefix: string) => void;
  /** Runs once, right before the next matching call is answered. */
  beforeNext: (method: string, pathPrefix: string, run: () => void) => void;
  /** Forgets every object, call and planned answer. */
  reset: () => void;
  /** Completes a checkout session the way Stripe does after payment. */
  completeSession: (sessionId: string, options?: { status?: string }) => Obj;
  /**
   * Changes a stored subscription (for example its status). `period` moves the
   * dates on its item; the invoice of a new period is unpaid until payPeriod.
   */
  setSubscription: (
    subscriptionId: string,
    patch: Obj & { period?: { start: number; end: number } },
  ) => Obj;
  /** Pays the invoice of the subscription's period and returns the invoice. */
  payPeriod: (subscriptionId: string) => Obj;
  close: () => Promise<void>;
};

export const startFakeStripe = async (args: {
  port: number;
  prices: PriceMap;
}): Promise<FakeStripe> => {
  const customers = new Map<string, Obj>();
  const subscriptions = new Map<string, Obj>();
  const sessions = new Map<string, Obj>();
  const invoices: Obj[] = [];
  const calls: { method: string; path: string }[] = [];
  const interceptors: {
    method: string;
    pathPrefix: string;
    fail: boolean;
    run?: () => void;
  }[] = [];

  const price = (priceId: string) => {
    const known = args.prices[priceId];
    return {
      id: priceId,
      object: "price",
      active: true,
      currency: "usd",
      product: `prod_sim_${known?.plan ?? "unknown"}`,
      unit_amount: 1000,
      recurring: { interval: known?.interval ?? "month", interval_count: 1 },
      metadata: {},
      type: "recurring",
    };
  };

  type Period = { start: number; end: number };

  // The API version the app asks for names the period on the item, and no
  // longer on the subscription.
  const subscriptionItems = (
    subscriptionId: string,
    priceId: string,
    period: Period,
  ) => ({
    object: "list",
    data: [
      {
        id: `si_${subscriptionId.slice(4)}`,
        object: "subscription_item",
        price: price(priceId),
        quantity: 1,
        current_period_start: period.start,
        current_period_end: period.end,
      },
    ],
    has_more: false,
  });

  const itemOf = (subscription: Obj) =>
    (subscription.items as ReturnType<typeof subscriptionItems>).data[0];
  const periodOf = (subscription: Obj): Period => {
    const item = itemOf(subscription);
    return { start: item.current_period_start, end: item.current_period_end };
  };
  const movePeriod = (subscription: Obj, period: Period) => {
    const item = itemOf(subscription);
    item.current_period_start = period.start;
    item.current_period_end = period.end;
  };

  /** The paid invoice of the subscription's period, made once. */
  const payPeriod = (subscription: Obj): Obj => {
    const period = periodOf(subscription);
    const paid = invoices.find((invoice) => {
      const line = (invoice.lines as { data: { period: Period }[] }).data[0];
      return (
        invoice._subscription === subscription.id &&
        line.period.start === period.start &&
        line.period.end === period.end
      );
    });
    if (paid) return paid;
    const invoice: Obj = {
      id: id("in"),
      object: "invoice",
      status: "paid",
      created: period.start,
      customer: subscription.customer,
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: subscription.id },
      },
      lines: {
        object: "list",
        data: [{ object: "line_item", amount: 1000, period }],
        has_more: false,
      },
      _subscription: subscription.id,
    };
    invoices.push(invoice);
    return invoice;
  };

  const makeSubscription = (fields: {
    customer: string;
    priceId: string;
    metadata: Obj;
    trialEnd?: number | null;
    status?: string;
    created?: number;
  }): Obj => {
    const subscriptionId = id("sub");
    const start = fields.created ?? now();
    const trialing = Boolean(fields.trialEnd);
    const subscription: Obj = {
      id: subscriptionId,
      object: "subscription",
      customer: fields.customer,
      status: fields.status ?? (trialing ? "trialing" : "active"),
      cancel_at_period_end: false,
      canceled_at: null,
      created: start,
      trial_start: trialing ? start : null,
      trial_end: trialing ? Number(fields.trialEnd) : null,
      metadata: fields.metadata,
      items: subscriptionItems(subscriptionId, fields.priceId, {
        start,
        end: trialing ? Number(fields.trialEnd) : start + 30 * DAY,
      }),
      livemode: false,
    };
    subscriptions.set(subscriptionId, subscription);
    if (subscription.status === "active") payPeriod(subscription);
    return subscription;
  };

  const missing = (res: import("node:http").ServerResponse, what: string) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "resource_missing",
          message: `No such ${what}`,
        },
      }),
    );
  };

  const list = (data: Obj[], url: string) => ({
    object: "list",
    data,
    has_more: false,
    url,
  });

  const addCustomer = (fields: Obj): Obj => {
    const customer: Obj = {
      id: id("cus"),
      object: "customer",
      email: null,
      name: null,
      metadata: {},
      deleted: false,
      ...fields,
    };
    customers.set(String(customer.id), customer);
    return customer;
  };

  const invalidRequest = (
    res: import("node:http").ServerResponse,
    message: string,
  ) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ error: { type: "invalid_request_error", message } }),
    );
  };

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://fake-stripe");
      const path = url.pathname;
      const method = req.method ?? "GET";
      calls.push({ method, path });
      const body =
        method === "GET" ? parseForm(url.search.slice(1)) : parseForm(raw);
      const send = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const match = (pattern: RegExp) => pattern.exec(path);
      let m: RegExpExecArray | null;

      const at = interceptors.findIndex(
        (i) => i.method === method && path.startsWith(i.pathPrefix),
      );
      if (at >= 0) {
        const [interceptor] = interceptors.splice(at, 1);
        interceptor.run?.();
        if (interceptor.fail) {
          // The SDK must not retry: one planned failure is one failed call.
          res.setHeader("stripe-should-retry", "false");
          return send(
            { error: { type: "api_error", message: "simulated failure" } },
            500,
          );
        }
      }

      // Customers
      if (method === "POST" && path === "/v1/customers") {
        return send(
          addCustomer({
            email: body.email ?? null,
            name: body.name ?? null,
            metadata: (body.metadata as Obj) ?? {},
          }),
        );
      }
      if (method === "GET" && path === "/v1/customers/search") {
        const query = String(body.query ?? "");
        const email = /email:'(.*)'/.exec(query)?.[1]?.toLowerCase();
        return send({
          object: "search_result",
          data: [...customers.values()].filter(
            (c) => String(c.email ?? "").toLowerCase() === email,
          ),
          has_more: false,
        });
      }
      if (method === "GET" && path === "/v1/customers") {
        const email = String(body.email ?? "").toLowerCase();
        return send(
          list(
            [...customers.values()].filter(
              (c) => !email || String(c.email ?? "").toLowerCase() === email,
            ),
            path,
          ),
        );
      }
      if ((m = match(/^\/v1\/customers\/([^/]+)$/))) {
        const customer = customers.get(m[1]);
        if (!customer) return missing(res, `customer: '${m[1]}'`);
        if (method === "POST") {
          const { metadata, ...rest } = body;
          Object.assign(customer, rest);
          customer.metadata = {
            ...(customer.metadata as Obj),
            ...((metadata as Obj) ?? {}),
          };
        }
        return send(customer);
      }

      // Prices and tax
      if ((m = match(/^\/v1\/prices\/([^/]+)$/))) {
        if (!args.prices[m[1]]) return missing(res, `price: '${m[1]}'`);
        return send(price(m[1]));
      }
      if (path === "/v1/tax/settings") {
        return send({ object: "tax.settings", status: "active", defaults: {} });
      }

      // Subscriptions
      if (method === "GET" && path === "/v1/subscriptions") {
        const status = String(body.status ?? "all");
        return send(
          list(
            [...subscriptions.values()].filter(
              (s) =>
                (!body.customer || s.customer === body.customer) &&
                (status === "all" || s.status === status),
            ),
            path,
          ),
        );
      }
      if ((m = match(/^\/v1\/subscriptions\/([^/]+)$/))) {
        const subscription = subscriptions.get(m[1]);
        if (!subscription) return missing(res, `subscription: '${m[1]}'`);
        if (method === "DELETE") {
          // Stripe refuses to cancel a subscription that already ended.
          if (
            subscription.status === "canceled" ||
            subscription.status === "incomplete_expired"
          ) {
            return missing(res, `subscription: '${m[1]}'`);
          }
          subscription.status = "canceled";
          subscription.canceled_at = now();
          return send(subscription);
        }
        if (method === "POST") {
          if (body.cancel_at_period_end !== undefined) {
            subscription.cancel_at_period_end =
              body.cancel_at_period_end === "true";
          }
          if (body.metadata) {
            subscription.metadata = {
              ...(subscription.metadata as Obj),
              ...(body.metadata as Obj),
            };
          }
          const items = body.items as Record<string, Obj> | undefined;
          const nextPrice = items?.["0"]?.price;
          if (typeof nextPrice === "string") {
            subscription.items = subscriptionItems(
              String(subscription.id),
              nextPrice,
              periodOf(subscription),
            );
          }
          if (body.trial_end === "now") {
            subscription.trial_end = now();
            subscription.status = "active";
            movePeriod(subscription, { start: now(), end: now() + 30 * DAY });
            payPeriod(subscription);
          }
        }
        return send(subscription);
      }

      // Invoices
      if (method === "GET" && path === "/v1/invoices") {
        return send(
          list(
            invoices.filter(
              (invoice) =>
                (!body.subscription ||
                  invoice._subscription === body.subscription) &&
                (!body.status || invoice.status === body.status),
            ),
            path,
          ),
        );
      }

      // Checkout
      if (method === "POST" && path === "/v1/checkout/sessions") {
        const sessionId = id("cs_test");
        const lineItems = body.line_items as Record<string, Obj> | undefined;
        const priceId = String(lineItems?.["0"]?.price ?? "");
        const subscriptionData = (body.subscription_data as Obj) ?? {};
        const session: Obj = {
          id: sessionId,
          object: "checkout.session",
          mode: "subscription",
          status: "open",
          payment_status: "unpaid",
          created: now(),
          customer: body.customer,
          subscription: null,
          metadata: (body.metadata as Obj) ?? {},
          success_url: body.success_url,
          cancel_url: body.cancel_url,
          url: `https://checkout.stripe.test/c/pay/${sessionId}`,
          amount_total: 1000,
          currency: "usd",
          _price: priceId,
          _subscriptionMetadata: (subscriptionData.metadata as Obj) ?? {},
          _trialEnd: subscriptionData.trial_end
            ? Number(subscriptionData.trial_end)
            : null,
        };
        sessions.set(sessionId, session);
        return send(session);
      }
      if (method === "GET" && path === "/v1/checkout/sessions") {
        return send(
          list(
            [...sessions.values()].filter(
              (s) =>
                (!body.customer || s.customer === body.customer) &&
                (!body.status || s.status === body.status),
            ),
            path,
          ),
        );
      }
      if ((m = match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/))) {
        const session = sessions.get(m[1]);
        if (!session) return missing(res, `checkout.session: '${m[1]}'`);
        if (session.status !== "open") {
          return invalidRequest(res, "Only open sessions can be expired");
        }
        session.status = "expired";
        return send(session);
      }
      if ((m = match(/^\/v1\/checkout\/sessions\/([^/]+)$/))) {
        const session = sessions.get(m[1]);
        if (!session) return missing(res, `checkout.session: '${m[1]}'`);
        const expand = JSON.stringify(body.expand ?? "");
        const subscription =
          expand.includes("subscription") &&
          typeof session.subscription === "string"
            ? subscriptions.get(session.subscription)
            : session.subscription;
        return send({ ...session, subscription });
      }

      // Billing portal
      if (path === "/v1/billing_portal/configurations") {
        return method === "GET"
          ? send(list([], path))
          : send({
              id: id("bpc"),
              object: "billing_portal.configuration",
              active: true,
              is_default: false,
            });
      }
      if (path === "/v1/billing_portal/sessions") {
        return send({
          id: id("bps"),
          object: "billing_portal.session",
          url: "https://billing.stripe.test/p/session",
        });
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: `fake Stripe has no ${method} ${path}`,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(args.port, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    customers,
    subscriptions,
    sessions,
    calls,
    addCustomer,
    addSubscription: (fields) => makeSubscription(fields),
    failNext: (method, pathPrefix) => {
      interceptors.push({ method, pathPrefix, fail: true });
    },
    beforeNext: (method, pathPrefix, run) => {
      interceptors.push({ method, pathPrefix, fail: false, run });
    },
    reset: () => {
      for (const store of [customers, subscriptions, sessions]) store.clear();
      invoices.length = 0;
      calls.length = 0;
      interceptors.length = 0;
    },
    completeSession: (sessionId, options = {}) => {
      const session = sessions.get(sessionId);
      if (!session) throw new Error(`no session ${sessionId}`);
      const subscription = makeSubscription({
        customer: String(session.customer),
        priceId: String(session._price),
        metadata: session._subscriptionMetadata as Obj,
        trialEnd: session._trialEnd as number | null,
        status: options.status,
      });
      session.status = "complete";
      session.payment_status = session._trialEnd
        ? "no_payment_required"
        : "paid";
      session.subscription = subscription.id;
      return subscription;
    },
    setSubscription: (subscriptionId, patch) => {
      const subscription = subscriptions.get(subscriptionId);
      if (!subscription) throw new Error(`no subscription ${subscriptionId}`);
      const { period, ...fields } = patch;
      Object.assign(subscription, fields);
      if (period) movePeriod(subscription, period);
      return subscription;
    },
    payPeriod: (subscriptionId) => {
      const subscription = subscriptions.get(subscriptionId);
      if (!subscription) throw new Error(`no subscription ${subscriptionId}`);
      return payPeriod(subscription);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
};
