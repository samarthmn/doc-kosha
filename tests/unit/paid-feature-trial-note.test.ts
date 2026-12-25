import assert from "node:assert/strict";
import test from "node:test";
import { listedPaidFeatures } from "@/components/billing/paidFeatureListing";
import {
  featureRequiresPaidSubscription,
  PAID_FEATURE_KEYS,
} from "@/modules/billing/features";
import { PLAN_IDS } from "@/modules/billing/types";

// Sprint 3 (DK-70), fix round 5, owner decision 4: the pricing page and the
// plan picker show "Included during the Essential free trial" under a paid
// feature on the plan with a trial, and only there. The words show only when
// the add-on reports the feature installed; Core alone lists none.

test("a plan with a trial lists its installed paid features with the approved trial words (round 5)", () => {
  const listed = listedPaidFeatures("essential", [...PAID_FEATURE_KEYS]);
  assert.ok(listed.length > 0, "Essential includes a paid feature");
  const trialIncluded = listed.filter(
    (feature) => !featureRequiresPaidSubscription(feature.key),
  );
  assert.ok(
    trialIncluded.some((feature) => feature.key === "audit_export"),
    "audit export keeps its trial rights (D2)",
  );
  for (const feature of trialIncluded) {
    assert.equal(feature.trialNote, "Included during the Essential free trial");
  }
});

// Pre-AI (DK-82), round 7 C, D2: trials do not include REST, MCP or AI
// processing, so on the plan with a trial those features say "Not included in
// the free trial" (they no longer show the positive trial words, and they are
// not left blank).
test("paid-only features say 'not included in the free trial' on the plan with a trial (Pre-AI D2, round 7 C)", () => {
  const listed = listedPaidFeatures("essential", [...PAID_FEATURE_KEYS]);
  const paidOnly = listed.filter((feature) =>
    featureRequiresPaidSubscription(feature.key),
  );
  assert.deepEqual(paidOnly.map((feature) => feature.key).sort(), [
    "ai_processing",
    "mcp_access",
    "rest_api",
  ]);
  for (const feature of paidOnly) {
    assert.equal(
      feature.trialNote,
      "Not included in the free trial",
      feature.key,
    );
  }
});

test("plans without a trial, and Core without the add-on, show no trial words (round 5)", () => {
  for (const planId of PLAN_IDS) {
    assert.deepEqual(listedPaidFeatures(planId, []), [], planId);
    if (planId === "essential") continue;
    for (const feature of listedPaidFeatures(planId, [...PAID_FEATURE_KEYS])) {
      assert.equal(feature.trialNote, null, planId);
    }
  }
});
