import assert from "node:assert/strict";
import test from "node:test";

import {
  SEED_ALLOW_REMOTE_ENV,
  assertSeedTargetAllowed,
  emptySeedCounts,
  formatSeedReport,
  parseSupabaseStatusEnv,
  seedLocalData,
  type SeedData,
} from "../../scripts/seed-local-data";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const everyId = (data: SeedData): string[] => [
  data.owner.id,
  data.teammate.id,
  ...data.outsideViewers.map((viewer) => viewer.id),
  ...data.workspaces.map((workspace) => workspace.id),
];

const domainOf = (email: string): string => email.split("@")[1] ?? "";

test("a hosted Supabase URL is refused unless DOCKOSHA_SEED_ALLOW_REMOTE=1", () => {
  assert.equal(SEED_ALLOW_REMOTE_ENV, "DOCKOSHA_SEED_ALLOW_REMOTE");
  assert.throws(
    () => assertSeedTargetAllowed("https://x.supabase.co", {}),
    /x\.supabase\.co.*DOCKOSHA_SEED_ALLOW_REMOTE=1/u,
  );
  for (const value of ["", "0", "true", "yes", " 1"]) {
    assert.throws(
      () =>
        assertSeedTargetAllowed("https://x.supabase.co", {
          DOCKOSHA_SEED_ALLOW_REMOTE: value,
        }),
      /DOCKOSHA_SEED_ALLOW_REMOTE=1/u,
      `DOCKOSHA_SEED_ALLOW_REMOTE=${JSON.stringify(value)} must not allow it`,
    );
  }
  assert.doesNotThrow(() =>
    assertSeedTargetAllowed("https://x.supabase.co", {
      DOCKOSHA_SEED_ALLOW_REMOTE: "1",
    }),
  );
});

test("only localhost and 127.0.0.1 count as local", () => {
  for (const url of [
    "http://localhost:54321",
    "http://127.0.0.1:54321",
    "http://LOCALHOST:54321/",
  ]) {
    assert.doesNotThrow(() => assertSeedTargetAllowed(url, {}), url);
  }
  for (const url of [
    "http://0.0.0.0:54321",
    "http://[::1]:54321",
    "http://127.0.0.2:54321",
    "https://localhost.x.supabase.co",
    "https://x.supabase.co/?host=localhost",
    "not a url",
    "",
  ]) {
    assert.throws(() => assertSeedTargetAllowed(url, {}), Error, url);
  }
  assert.throws(
    () =>
      assertSeedTargetAllowed("not a url", { DOCKOSHA_SEED_ALLOW_REMOTE: "1" }),
    /not a valid URL/u,
  );
});

test("the seed has one workspace per plan, one teammate and outside viewers on exactly two domains", () => {
  const data = seedLocalData();

  assert.deepEqual(
    data.workspaces.map((workspace) => [workspace.name, workspace.planId]),
    [
      ["Seed Free", "free"],
      ["Seed Essential", "essential"],
      ["Seed Plus", "plus"],
      ["Seed Max", "max"],
    ],
  );
  assert.equal(data.owner.email, "owner@seed.test");
  assert.equal(data.teammate.email, "teammate@seed.test");
  assert.deepEqual(
    data.outsideViewers.map((viewer) => viewer.email),
    ["ana@alpha.test", "ben@alpha.test", "cleo@beta.test"],
  );
  assert.deepEqual(
    [...new Set(data.outsideViewers.map((viewer) => domainOf(viewer.email)))],
    ["alpha.test", "beta.test"],
  );

  // The owner holds every workspace; the one other member is the teammate.
  const ownerships = data.memberships.filter(({ role }) => role === "owner");
  assert.deepEqual(
    ownerships.map(({ workspaceId, userId }) => [workspaceId, userId]),
    data.workspaces.map((workspace) => [workspace.id, data.owner.id]),
  );
  assert.deepEqual(
    [...new Set(data.memberships.map(({ userId }) => userId))],
    [data.owner.id, data.teammate.id],
  );
  // Free workspaces include one owner only, so the teammate is on the paid
  // plans.
  const teammateWorkspaces = data.memberships
    .filter(({ role }) => role === "teammate")
    .map(({ workspaceId }) => workspaceId);
  assert.deepEqual(
    teammateWorkspaces,
    data.workspaces
      .filter((workspace) => workspace.planId !== "free")
      .map((workspace) => workspace.id),
  );
  for (const viewer of data.outsideViewers) {
    assert.equal(
      data.memberships.some(({ userId }) => userId === viewer.id),
      false,
      `${viewer.email} must stay outside every workspace`,
    );
  }
});

test("every id is the same on two calls, and each is a distinct UUID", () => {
  const first = everyId(seedLocalData());
  const second = everyId(seedLocalData());
  assert.deepEqual(second, first);
  assert.equal(new Set(first).size, first.length);
  for (const id of first) assert.match(id, UUID);
});

test("the report prints created, updated and unchanged counts per kind and in total", () => {
  const counts = emptySeedCounts();
  counts.users.created = 5;
  counts.workspaces.unchanged = 4;
  counts.members.updated = 1;
  assert.deepEqual(formatSeedReport(counts), [
    "users: 5 created, 0 updated, 0 unchanged",
    "workspaces: 0 created, 0 updated, 4 unchanged",
    "subscriptions: 0 created, 0 updated, 0 unchanged",
    "members: 0 created, 1 updated, 0 unchanged",
    "total: 5 created, 1 updated, 4 unchanged",
  ]);
});

test("the local stack's URL and service key are read from supabase status output", () => {
  const output = [
    'API_URL="http://127.0.0.1:54321"',
    "SERVICE_ROLE_KEY=service-role-placeholder",
    'MAILPIT_URL="http://127.0.0.1:54324"',
    "",
  ].join("\n");
  assert.deepEqual(parseSupabaseStatusEnv(output), {
    apiUrl: "http://127.0.0.1:54321",
    serviceRoleKey: "service-role-placeholder",
    mailpitUrl: "http://127.0.0.1:54324",
  });
  assert.deepEqual(
    parseSupabaseStatusEnv('INBUCKET_URL="http://127.0.0.1:54324"'),
    {
      apiUrl: undefined,
      serviceRoleKey: undefined,
      mailpitUrl: "http://127.0.0.1:54324",
    },
  );
});
