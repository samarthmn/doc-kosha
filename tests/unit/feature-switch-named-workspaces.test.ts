import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";

// A paid feature can be off, on for named workspaces, or on for everyone. The
// price lists name it only when it is on for everyone.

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

const NAMED = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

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
    "AI_NAMED_WORKSPACES",
    "BILLING_PERIOD_DATES",
    "MEMBER_ACCESS_WRITES",
  ]) {
    env[name] = undefined;
  }
});

test("each feature follows its own switch, and both share one list", async () => {
  const { env, switches } = await load();
  const on = (workspaceId: string | null) => [
    switches.aiProcessingEnabledFor(workspaceId),
    switches.mcpAccessEnabledFor(workspaceId),
  ];
  assert.deepEqual(on(NAMED), [false, false], "unset is off");
  env.AI_NAMED_WORKSPACES = NAMED;
  assert.deepEqual(on(NAMED), [false, false], "a name alone opens nothing");
  env.AI_PROCESSING = " Named ";
  assert.deepEqual(on(NAMED), [true, false]);
  assert.deepEqual(on(OTHER), [false, false]);
  assert.deepEqual(on(null), [false, false]);
  env.MCP_ACCESS = "named";
  assert.deepEqual(on(NAMED), [true, true]);
  env.AI_PROCESSING = "on";
  assert.deepEqual(on(OTHER), [true, false]);
  env.AI_PROCESSING = "yes please";
  assert.deepEqual(on(NAMED), [false, true], "an unknown value is off");
});

test("a malformed id names nobody and leaves the others as they are", async (t) => {
  const { env, switches } = await load();
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  env.AI_PROCESSING = "named";
  env.AI_NAMED_WORKSPACES = `*, ${NAMED.toUpperCase()}\n${SECOND},${OTHER.slice(0, -1)} %`;
  assert.equal(switches.aiProcessingEnabledFor(NAMED), true);
  assert.equal(switches.aiProcessingEnabledFor(SECOND), true);
  for (const nobody of [OTHER, OTHER.slice(0, -1), "*", "%", "", undefined]) {
    assert.equal(switches.aiProcessingEnabledFor(nobody), false, nobody);
  }
  assert.equal(warnings.length, 1, "said once, not at every request");
  assert.equal(warnings[0].includes(NAMED), false, "without the ids");
});

test("a feature for named workspaces is announced to nobody", async () => {
  const { env, access } = await load();
  env.AI_PROCESSING = "named";
  env.AI_NAMED_WORKSPACES = NAMED;
  assert.equal(access.isPaidFeatureEnabled("ai_processing", NAMED), true);
  assert.equal(access.isPaidFeatureEnabled("ai_processing", OTHER), false);
  assert.equal(access.isPaidFeatureOpenToEveryone("ai_processing"), false);
  env.AI_PROCESSING = "on";
  assert.equal(access.isPaidFeatureOpenToEveryone("ai_processing"), true);
  assert.equal(access.isPaidFeatureOpenToEveryone("mcp_access"), false);
  assert.equal(access.isPaidFeatureOpenToEveryone("audit_export"), true);
  assert.equal(access.isPaidFeatureOpenToEveryone("something else"), false);
});

test("access needs plan, add-on and switch, and says when it could not be read", async () => {
  const { env, access } = await load();
  env.AI_PROCESSING = "named";
  env.AI_NAMED_WORKSPACES = NAMED;
  const ask = (workspaceId: string, eligible: boolean | null | "throws") =>
    access.getFeatureAccess(workspaceId, "ai_processing", {
      hasWorkspaceFeature: async () => {
        if (eligible === "throws") throw new Error("no database");
        return eligible;
      },
      isPaidFeatureInstalled: () => true,
    });
  assert.equal((await ask(NAMED, true)).allowed, true);
  assert.equal((await ask(OTHER, true)).allowed, false);
  assert.deepEqual(await ask(NAMED, false), {
    eligible: false,
    installed: true,
    enabled: true,
    allowed: false,
  });
  for (const unread of [null, "throws"] as const) {
    const answer = await ask(NAMED, unread);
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
