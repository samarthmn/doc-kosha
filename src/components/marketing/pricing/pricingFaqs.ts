import pricingCopy from "@/content/pricing.json";

type PricingFaq = { q: string; a: string; requires?: string };

/**
 * The pricing questions to show. One with `requires` names a paid feature and
 * is listed only when the server offers that feature.
 */
export const listedPricingFaqs = (
  offered: readonly string[],
): { q: string; a: string }[] =>
  (pricingCopy.faq.items as readonly PricingFaq[])
    .filter(({ requires }) => !requires || offered.includes(requires))
    .map(({ q, a }) => ({ q, a }));
