import Stripe from "stripe";

import { clientEnv, serverEnv } from "@/lib/env";
import { StripeMode, getStripeMode } from "../stripePriceIds";

const STRIPE_API_VERSION = "2025-11-17.clover" as Stripe.LatestApiVersion;

let stripeSingleton: Stripe | null = null;

type StripeApiEndpoint = Pick<
  Stripe.StripeConfig,
  "host" | "port" | "protocol"
>;

/**
 * Local only: point the Stripe SDK at a simulated Stripe API when
 * `STRIPE_API_BASE_URL` is set. The setting is honoured only when the app
 * environment is `local` and the Stripe mode is `local`; on staging or
 * production it is ignored and the SDK talks to Stripe itself.
 */
const getLocalStripeApiEndpoint = (): StripeApiEndpoint => {
  const baseUrl = serverEnv.STRIPE_API_BASE_URL;
  if (!baseUrl) return {};

  const isLocal =
    clientEnv.NEXT_PUBLIC_APP_ENV === "local" &&
    getStripeMode(serverEnv.STRIPE_MODE) === "local";
  if (!isLocal) return {};

  const url = new URL(baseUrl);
  const protocol = url.protocol.replace(/:$/, "");
  if (protocol !== "http" && protocol !== "https") {
    throw new Error("STRIPE_API_BASE_URL must use http or https");
  }

  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port || (protocol === "https" ? 443 : 80),
    protocol,
  };
};

type StripeConfig = {
  stripe: Stripe;
  mode: StripeMode;
  webhookSecret?: string | null;
};

export const getStripeConfig = (): StripeConfig => {
  const secretKey = serverEnv.STRIPE_SECRET_KEY;
  const mode = getStripeMode(serverEnv.STRIPE_MODE);
  const webhookSecret = serverEnv.STRIPE_WEBHOOK_SECRET;

  if (!secretKey) {
    throw new Error("Stripe secret key is not configured");
  }

  if (!stripeSingleton) {
    stripeSingleton = new Stripe(secretKey, {
      apiVersion: STRIPE_API_VERSION,
      ...getLocalStripeApiEndpoint(),
    });
  }

  return {
    stripe: stripeSingleton,
    mode,
    webhookSecret,
  };
};

export const requireWebhookSecret = (): string => {
  const { webhookSecret } = getStripeConfig();
  if (!webhookSecret) {
    throw new Error("Stripe webhook secret is not configured");
  }
  return webhookSecret;
};
