import "server-only";

import type {
  ExtensionBillingHost,
  ExtensionOneTimeCheckoutInput,
} from "@dockosha/extension-api";
import Stripe from "stripe";
import { z } from "zod";

import { getDeploymentEnv } from "@/lib/deployment";
import { clientEnv, serverEnv } from "@/lib/env";
import { sanitizeInternalReturnPath } from "@/lib/internalReturnPath";
import { createSupabaseServiceClient } from "@/lib/supabase/serviceClient";
import {
  callerHasPermission,
  parseServiceCaller,
  serviceFailure,
  serviceForbidden,
  serviceInvalidInput,
  serviceOk,
  type ServiceCaller,
} from "@/server/serviceCaller";
import { getStripeConfig } from "./stripeClient";

// One-time payment checkouts for the add-on (Pre-AI, item 28): the
// implementation behind the host's `billing.createOneTimeCheckout`.
//
// - The caller's user must own the workspace (`user_is_workspace_owner`).
// - The session is a Stripe Checkout session in `payment` mode with one
//   line item built from the input. It never creates, updates or attaches a
//   subscription, and it never changes the workspace's Stripe customer: an
//   existing customer id is reused as it is, otherwise Stripe takes the
//   owner's email for this payment only. Subscription billing is untouched.
// - Core sets, and the input cannot override, these metadata keys on the
//   session and on its payment intent: `workspace_id`, `dockosha_addon_id`,
//   `dockosha_reference` (the input's `reference`) and
//   `dockosha_checkout_kind = "one_time"`. `client_reference_id` is the
//   reference as well.
// - The success and cancel addresses are app paths on the app's own origin.
//   Opening them grants nothing: credit comes only from a verified webhook
//   event, which Core hands to the add-on's billing handler.
// - Refused (503 PAYMENTS_UNAVAILABLE) when Stripe is not configured, when a
//   production deployment runs in Stripe's `local` mode, and when a
//   deployment that is not production holds a live key. No live key is ever
//   used outside production.
//
// The webhook keeps doing Core's subscription work first and unchanged;
// payment-mode sessions have no subscription, so Core's own handling skips
// them as before.

export type OneTimeCheckoutOperation =
  ExtensionBillingHost["createOneTimeCheckout"];

type OneTimeCheckoutResult = Awaited<ReturnType<OneTimeCheckoutOperation>>;

export type OneTimeCheckoutOptions = {
  /** The add-on asking; recorded in the session's metadata. */
  addonId?: string;
};

/** Metadata keys Core owns on a one-time checkout. */
export const ONE_TIME_CHECKOUT_METADATA = {
  workspaceId: "workspace_id",
  addonId: "dockosha_addon_id",
  reference: "dockosha_reference",
  kind: "dockosha_checkout_kind",
} as const;

export const ONE_TIME_CHECKOUT_KIND = "one_time";

const RESERVED_METADATA_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(ONE_TIME_CHECKOUT_METADATA),
  // Keys Core's subscription work reads; never let a one-time session carry
  // them, so no subscription logic can ever mistake it for a plan purchase.
  "plan_id",
  "billing_interval",
  "price_id",
  "billing_offer_id",
]);

// Stripe allows 50 metadata keys of at most 40 characters, values of at
// most 500. Core uses four, so the add-on gets at most 20.
const MAX_ADDON_METADATA_KEYS = 20;
const ADDON_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const METADATA_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

const appPathSchema = z
  .string()
  .max(1_000)
  .refine((value) => sanitizeInternalReturnPath(value) === value, {
    message: "Expected an app path starting with a single /",
  });

const inputSchema = z
  .object({
    reference: z.string().regex(REFERENCE_PATTERN),
    productName: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500).optional(),
    currency: z.string().regex(/^[a-z]{3}$/),
    // Stripe's largest unit amount has eight digits.
    unitAmount: z.number().int().min(1).max(99_999_999),
    quantity: z.number().int().min(1).max(1_000),
    successPath: appPathSchema,
    cancelPath: appPathSchema,
    metadata: z
      .record(z.string().regex(METADATA_KEY_PATTERN), z.string().max(500))
      .refine((value) => Object.keys(value).length <= MAX_ADDON_METADATA_KEYS, {
        message: `At most ${MAX_ADDON_METADATA_KEYS} metadata keys`,
      })
      .refine(
        (value) =>
          Object.keys(value).every((key) => !RESERVED_METADATA_KEYS.has(key)),
        { message: "A metadata key is reserved by Core" },
      )
      .optional(),
  })
  .strict()
  .refine((value) => value.unitAmount * value.quantity <= 99_999_999, {
    message: "The total is too large",
    path: ["quantity"],
  });

const paymentsUnavailable = (message: string) =>
  serviceFailure(503, "PAYMENTS_UNAVAILABLE", message);

const providerError = () =>
  serviceFailure(
    502,
    "PAYMENT_PROVIDER_ERROR",
    "The payment provider could not start the checkout. Try again.",
  );

const isLiveSecretKey = (key: string): boolean =>
  key.startsWith("sk_live_") || key.startsWith("rk_live_");

/**
 * Why payments must not start in this deployment, or null when they may.
 * Never names or echoes a key.
 */
const paymentsRefusal = (): string | null => {
  const secretKey = serverEnv.STRIPE_SECRET_KEY;
  if (!secretKey) return "Payments are not configured on this service.";

  const deployment = getDeploymentEnv();
  let mode: string;
  try {
    mode = getStripeConfig().mode;
  } catch {
    return "Payments are not configured on this service.";
  }
  if (deployment === "production" && mode === "local") {
    return "Payments are not available: this production service runs in local payment mode.";
  }
  if (deployment !== "production" && isLiveSecretKey(secretKey)) {
    return "Payments are not available: live payment keys are refused outside production.";
  }
  return null;
};

/** Whether this service can take a one-time payment at all. */
export const oneTimePaymentsAvailable = (): boolean =>
  paymentsRefusal() === null;

const appOrigin = (): string => new URL(clientEnv.NEXT_PUBLIC_APP_URL).origin;

const absoluteAppUrl = (path: string): string =>
  new URL(path, appOrigin()).toString();

type WorkspaceBillingContext = {
  customerId: string | null;
  ownerEmail: string | null;
};

/**
 * The workspace's existing Stripe customer (read only) and the owner's
 * email. A one-time checkout never creates or updates a customer itself.
 */
const loadBillingContext = async (
  caller: ServiceCaller,
): Promise<WorkspaceBillingContext | null> => {
  const admin = createSupabaseServiceClient();
  const [subscription, user] = await Promise.all([
    admin
      .from("workspace_subscriptions")
      .select("provider_customer_id")
      .eq("workspace_id", caller.workspaceId)
      .maybeSingle(),
    admin.auth.admin.getUserById(caller.userId),
  ]);
  if (subscription.error || user.error) {
    console.error("[billing/one-time-checkout] could not read the workspace", {
      workspaceId: caller.workspaceId,
      subscriptionError: subscription.error?.code,
      userError: user.error?.status,
    });
    return null;
  }
  return {
    customerId: subscription.data?.provider_customer_id ?? null,
    ownerEmail: user.data.user?.email?.trim().toLowerCase() || null,
  };
};

const isMissingResource = (error: unknown): boolean =>
  error instanceof Stripe.errors.StripeInvalidRequestError &&
  error.code === "resource_missing";

/**
 * Starts a one-time payment checkout for `caller.workspaceId`. Same
 * signature as `ExtensionBillingHost.createOneTimeCheckout`; the host binds
 * `options.addonId` (see `createOneTimeCheckoutForAddon`).
 */
export const createOneTimeCheckout = async (
  callerInput: ServiceCaller,
  input: ExtensionOneTimeCheckoutInput,
  options: OneTimeCheckoutOptions = {},
): Promise<OneTimeCheckoutResult> => {
  const parsedCaller = parseServiceCaller(callerInput);
  if (!parsedCaller.ok) return parsedCaller;
  const caller = parsedCaller.caller;

  const addonId = options.addonId?.trim() ?? "";
  if (addonId && !ADDON_ID_PATTERN.test(addonId)) {
    return serviceInvalidInput("The add-on id is not valid.");
  }

  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    return serviceInvalidInput("The checkout is not valid.");
  }
  const checkout = parsed.data;

  if (!(await callerHasPermission(caller, { kind: "workspace.owner" }))) {
    return serviceForbidden(
      "Only the workspace owner can start a payment for this workspace.",
    );
  }

  const refusal = paymentsRefusal();
  if (refusal) return paymentsUnavailable(refusal);

  const context = await loadBillingContext(caller);
  if (!context) {
    return serviceFailure(500, "SERVER_ERROR", "Server error");
  }

  const metadata: Record<string, string> = {
    ...(checkout.metadata ?? {}),
    [ONE_TIME_CHECKOUT_METADATA.workspaceId]: caller.workspaceId,
    [ONE_TIME_CHECKOUT_METADATA.reference]: checkout.reference,
    [ONE_TIME_CHECKOUT_METADATA.kind]: ONE_TIME_CHECKOUT_KIND,
    ...(addonId ? { [ONE_TIME_CHECKOUT_METADATA.addonId]: addonId } : {}),
  };

  const baseParams: Stripe.Checkout.SessionCreateParams = {
    mode: "payment",
    client_reference_id: checkout.reference,
    line_items: [
      {
        quantity: checkout.quantity,
        price_data: {
          currency: checkout.currency,
          unit_amount: checkout.unitAmount,
          product_data: {
            name: checkout.productName,
            ...(checkout.description
              ? { description: checkout.description }
              : {}),
          },
        },
      },
    ],
    metadata,
    payment_intent_data: { metadata },
    success_url: absoluteAppUrl(checkout.successPath),
    cancel_url: absoluteAppUrl(checkout.cancelPath),
  };

  const withCustomer = (
    customerId: string | null,
  ): Stripe.Checkout.SessionCreateParams =>
    customerId
      ? { ...baseParams, customer: customerId }
      : {
          ...baseParams,
          ...(context.ownerEmail ? { customer_email: context.ownerEmail } : {}),
        };

  let session: Stripe.Checkout.Session;
  try {
    const { stripe } = getStripeConfig();
    try {
      session = await stripe.checkout.sessions.create(
        withCustomer(context.customerId),
      );
    } catch (error) {
      // A stored customer that Stripe no longer has: pay by email instead,
      // and leave the stored id for Core's subscription code to repair.
      if (!context.customerId || !isMissingResource(error)) throw error;
      session = await stripe.checkout.sessions.create(withCustomer(null));
    }
  } catch (error) {
    console.error("[billing/one-time-checkout] Stripe refused the session", {
      workspaceId: caller.workspaceId,
      addonId: addonId || null,
      type: error instanceof Stripe.errors.StripeError ? error.type : null,
      code: error instanceof Stripe.errors.StripeError ? error.code : null,
    });
    return providerError();
  }

  if (!session.url || session.mode !== "payment") {
    console.error("[billing/one-time-checkout] unexpected session", {
      workspaceId: caller.workspaceId,
      sessionId: session.id,
      mode: session.mode,
      hasUrl: Boolean(session.url),
    });
    return providerError();
  }

  return serviceOk({
    checkoutSessionId: session.id,
    url: session.url,
    expiresAt: new Date(session.expires_at * 1_000).toISOString(),
  });
};

/** `createOneTimeCheckout` bound to one add-on, for the host object. */
export const createOneTimeCheckoutForAddon =
  (addonId: string): OneTimeCheckoutOperation =>
  (caller, input) =>
    createOneTimeCheckout(caller, input, { addonId });
