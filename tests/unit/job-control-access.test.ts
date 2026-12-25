import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decideJobControlAccess } from "../../src/server/jobs/controlAccess";

// Sprint 3 (DK-70), task 10: the job time controls ("run now", a simulated
// date) work only for a listed operator on staging. Production and local
// deployments refuse them for everyone, listed or not.

const operator = {
  id: "5c000000-0000-4000-8000-000000000001",
  email: "op@example.test",
};
const other = {
  id: "5c000000-0000-4000-8000-000000000002",
  email: "other@example.test",
};
const operators = [operator.email, "5c000000-0000-4000-8000-0000000000ff"];

test("staging: a listed operator, by email or by user id, may use the controls", () => {
  assert.deepEqual(
    decideJobControlAccess({
      deployment: "staging",
      operators,
      user: operator,
    }),
    {
      allowed: true,
    },
  );
  assert.deepEqual(
    decideJobControlAccess({
      deployment: "staging",
      operators,
      user: { id: "5C000000-0000-4000-8000-0000000000FF", email: null },
    }),
    { allowed: true },
  );
  assert.deepEqual(
    decideJobControlAccess({
      deployment: "staging",
      operators: ["  OP@Example.TEST "],
      user: operator,
    }),
    { allowed: true },
  );
});

test("staging: anyone else is refused, and so is a caller with no session", () => {
  assert.deepEqual(
    decideJobControlAccess({ deployment: "staging", operators, user: other }),
    {
      allowed: false,
      status: 403,
      reason: "not_an_operator",
    },
  );
  assert.deepEqual(
    decideJobControlAccess({ deployment: "staging", operators, user: null }),
    {
      allowed: false,
      status: 401,
      reason: "not_signed_in",
    },
  );
  assert.deepEqual(
    decideJobControlAccess({
      deployment: "staging",
      operators: [],
      user: operator,
    }),
    {
      allowed: false,
      status: 403,
      reason: "not_an_operator",
    },
  );
  // An empty email never matches an empty or blank list entry.
  assert.equal(
    decideJobControlAccess({
      deployment: "staging",
      operators: ["", " "],
      user: { id: "", email: "" },
    }).allowed,
    false,
  );
});

test("production and local refuse everyone, the listed operator included", () => {
  for (const deployment of ["production", "local"] as const) {
    for (const user of [operator, other, null]) {
      assert.deepEqual(
        decideJobControlAccess({ deployment, operators, user }),
        { allowed: false, status: 404, reason: "not_staging" },
        `${deployment} ${user?.email ?? "no session"}`,
      );
    }
  }
});

test("the control route decides with the deployment and the operator list on every call", () => {
  const route = readFileSync(
    "src/app/api/internal/jobs/control/route.ts",
    "utf8",
  );
  assert.match(
    route,
    /decideJobControlAccess\(\{\s*deployment: getDeploymentEnv\(\),\s*operators: stagingJobOperators\(\),/,
  );
  const handlers = route.match(/export async function (GET|POST)\(/g) ?? [];
  assert.ok(handlers.length >= 1, "the route has handlers");
  for (const name of ["GET", "POST"]) {
    const start = route.indexOf(`export async function ${name}(`);
    if (start === -1) continue;
    const head = route.slice(start, start + 200);
    assert.match(
      head,
      /const refused = await authorize\(\);\s*if \(refused\) return refused;/,
      `${name} checks first`,
    );
  }
});
