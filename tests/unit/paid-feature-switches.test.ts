import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";

// A paid feature is off or on, for every workspace alike. The plan decides which
// workspaces may use it.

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

const nodeRequire = createRequire(import.meta.url);
const serverOnlyPath = nodeRequire.resolve("server-only");
nodeRequire.cache[serverOnlyPath] = {
  id: serverOnlyPath,
  filename: serverOnlyPath,
  loaded: true,
  exports: {},
} as unknown as NodeJS.Module;

const WORKSPACE = "11111111-1111-4111-8111-111111111111";

const load = async () => ({
  env: (await import("@/lib/env")).serverEnv as unknown as Record<
    string,
    string | undefined
  >,
  switches: await import("@/lib/featureSwitches"),
  changed: await import("@/lib/changedPathSwitches"),
  access: await import("@/modules/billing/server/featureAccess"),
});

beforeEach(async () => {
  const { env } = await load();
  for (const name of [
    "AI_PROCESSING",
    "MCP_ACCESS",
    "BILLING_PERIOD_DATES",
    "MEMBER_ACCESS_WRITES",
  ]) {
    env[name] = undefined;
  }
});

test("each feature follows its own switch, and an unknown value is off", async () => {
  const { env, switches, access } = await load();
  const on = () => [
    switches.aiProcessingEnabled(),
    switches.mcpAccessEnabled(),
  ];
  assert.deepEqual(on(), [false, false], "unset is off");
  env.AI_PROCESSING = " On ";
  assert.deepEqual(on(), [true, false]);
  assert.equal(access.isPaidFeatureEnabled("ai_processing"), true);
  assert.equal(access.isPaidFeatureEnabled("mcp_access"), false);
  assert.equal(access.isPaidFeatureEnabled("audit_export"), true);
  assert.equal(access.isPaidFeatureEnabled("something else"), false);
  env.MCP_ACCESS = "on";
  assert.deepEqual(on(), [true, true]);
  for (const unknown of ["yes please", "named"]) {
    env.AI_PROCESSING = unknown;
    assert.deepEqual(on(), [false, true], unknown);
  }
});

test("access needs plan, add-on and switch, and says when it could not be read", async () => {
  const { env, access } = await load();
  const ask = (eligible: boolean | null | "throws") =>
    access.getFeatureAccess(WORKSPACE, "ai_processing", {
      hasWorkspaceFeature: async () => {
        if (eligible === "throws") throw new Error("no database");
        return eligible;
      },
      isPaidFeatureInstalled: () => true,
    });
  assert.equal((await ask(true)).allowed, false, "the switch is off");
  env.AI_PROCESSING = "on";
  assert.equal((await ask(true)).allowed, true);
  assert.deepEqual(await ask(false), {
    eligible: false,
    installed: true,
    enabled: true,
    allowed: false,
  });
  for (const unread of [null, "throws"] as const) {
    const answer = await ask(unread);
    assert.equal(answer.allowed, false);
    assert.equal(answer.unreadable, true);
  }
});

test("the two off switches of changed paths default to the new way", async () => {
  const { env, changed } = await load();
  assert.equal(changed.usesBillingPeriodDates(), true);
  assert.equal(changed.usesSessionForMemberAccessWrites(), true);
  env.BILLING_PERIOD_DATES = "OFF";
  env.MEMBER_ACCESS_WRITES = "service";
  assert.equal(changed.usesBillingPeriodDates(), false);
  assert.equal(changed.usesSessionForMemberAccessWrites(), false);
  env.BILLING_PERIOD_DATES = "of";
  env.MEMBER_ACCESS_WRITES = "";
  assert.equal(changed.usesBillingPeriodDates(), true);
  assert.equal(changed.usesSessionForMemberAccessWrites(), true);
});
