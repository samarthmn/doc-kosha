import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  listedPaidFeatures,
  monthlyAiUse,
} from "@/components/billing/paidFeatureListing";
import {
  getPlanDifferences,
  getPlanFeatureGroups,
  getTrialNotes,
  isInEveryPlan,
  type PlanFeature,
} from "@/components/marketing/pricing/planFeatures";
import PricingDetailedFeatures from "@/components/marketing/pricing/PricingDetailedFeatures";
import { listedPricingFaqs } from "@/components/marketing/pricing/pricingFaqs";
import { PAID_FEATURE_KEYS } from "@/modules/billing/features";
import { PAID_PLAN_IDS } from "@/modules/billing/types";

const PAID_WORDS = /\bAI\b|\bMCP\b|\bAPI\b|assistant|audit log export|credits/i;

const featuresOf = (
  offered: Parameters<typeof getPlanFeatureGroups>[0],
): Map<string, PlanFeature> =>
  new Map(
    getPlanFeatureGroups(offered)
      .flatMap((group) => group.sections)
      .flatMap((section) => section.features)
      .map((feature) => [feature.key, feature]),
  );

test("the standalone app lists Core features only and claims no paid one", () => {
  const groups = getPlanFeatureGroups([]);
  assert.deepEqual(
    groups.map((group) => group.id),
    ["core"],
  );
  const html = renderToStaticMarkup(
    React.createElement(PricingDetailedFeatures, { groups }),
  );
  assert.doesNotMatch(html, PAID_WORDS);
  assert.doesNotMatch(JSON.stringify(groups), PAID_WORDS);
  assert.doesNotMatch(JSON.stringify(getTrialNotes([])), PAID_WORDS);
  assert.doesNotMatch(JSON.stringify(listedPricingFaqs([])), PAID_WORDS);
});

test("each paid feature is listed only when it is offered", () => {
  assert.deepEqual(
    getPlanFeatureGroups([...PAID_FEATURE_KEYS]).map((group) => group.id),
    ["core", "premium", "ai"],
  );
  const audit = featuresOf(["audit_export"]);
  assert.ok(audit.has("audit-export"));
  for (const key of ["rest-api", "api-requests", "assistants", "ai-credits"]) {
    assert.equal(audit.has(key), false, key);
  }
  const assistants = featuresOf(["mcp_access"]).get("assistants");
  assert.doesNotMatch(assistants?.description ?? "", /DocKosha AI|credits/);
});

test("Free includes no paid feature and keeps its limits", () => {
  for (const group of getPlanFeatureGroups([...PAID_FEATURE_KEYS])) {
    for (const feature of group.sections.flatMap((s) => s.features)) {
      if (group.id !== "core") {
        assert.equal(feature.values.free.included, false, feature.key);
        for (const planId of PAID_PLAN_IDS) {
          assert.equal(feature.values[planId].included, true, feature.key);
        }
      }
    }
  }
  const core = featuresOf([]);
  assert.equal(core.get("storage")?.values.free.text, "250 MB");
  assert.equal(core.get("storage")?.values.essential.text, "5 GB");
  assert.equal(core.get("bandwidth")?.values.free.text, "2 GB a month");
  assert.equal(core.get("file-types")?.values.free.text, "PDF only");
  for (const key of ["versions", "custom-domain", "branding"]) {
    assert.equal(core.get(key)?.values.free.included, false, key);
  }
  const limits = new Set(getPlanDifferences(getPlanFeatureGroups([])));
  for (const feature of core.values()) {
    assert.equal(isInEveryPlan(feature), !limits.has(feature), feature.key);
  }
});

test("the monthly AI work of each paid plan is said in questions and pages, never in dollars", () => {
  const row = featuresOf(["ai_processing"]).get("ai-credits");
  assert.deepEqual(row?.values, {
    free: { included: false },
    essential: {
      included: true,
      text: "About 100 questions",
      detail: "or 500 scanned pages (5,000 credits)",
    },
    plus: {
      included: true,
      text: "About 600 questions",
      detail: "or 3,000 scanned pages (30,000 credits)",
    },
    max: {
      included: true,
      text: "About 4,000 questions",
      detail: "or 20,000 scanned pages (200,000 credits)",
    },
  });
  assert.equal(monthlyAiUse("max", ["rest_api"]), null);
  const [listed] = listedPaidFeatures("plus", ["ai_processing"]);
  assert.equal(
    listed.includedNote,
    "About 600 AI questions, or 3,000 scanned pages, every month",
  );
  const faq = JSON.stringify(listedPricingFaqs(["ai_processing"]));
  for (const planId of PAID_PLAN_IDS) {
    const { questions = "?" } = monthlyAiUse(planId, ["ai_processing"]) ?? {};
    assert.ok(faq.includes(`about ${questions}`), `the FAQ names ${questions}`);
  }
  const ai = JSON.stringify(getPlanFeatureGroups(["ai_processing"]).at(-1));
  assert.doesNotMatch(`${ai} ${listed.includedNote}`, /\$\d/);
});

test("the trial notes separate what a trial includes from what it does not", () => {
  const notes = getTrialNotes([...PAID_FEATURE_KEYS]).join(" ");
  assert.match(notes, /also includes: Audit log export\./);
  assert.match(
    notes,
    /Not in the trial: REST API access, Connected assistants, and DocKosha AI\./,
  );
});
