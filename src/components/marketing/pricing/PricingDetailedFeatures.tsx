import React from "react";
import Link from "next/link";
import { ArrowRight, Check } from "@phosphor-icons/react/ssr";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import pricingCopy from "@/content/pricing.json";
import PlanFeatureTable from "./PlanFeatureTable";
import { getPlanDifferences, type PlanFeatureGroup } from "./planFeatures";

interface PricingDetailedFeaturesProps {
  groups: readonly PlanFeatureGroup[];
  className?: string;
}

/** The short form of /pricing/features: the differences, then every name. */
const PricingDetailedFeatures: React.FC<PricingDetailedFeaturesProps> = ({
  groups,
  className,
}) => {
  const copy = pricingCopy.planFeatures;
  const differences = getPlanDifferences(groups);

  return (
    <div className={cn("py-8", className)}>
      <div className="mb-10 flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="max-w-xl text-3xl font-medium tracking-[-0.03em] md:text-4xl">
            {copy.title}
          </h2>
          <p className="mt-4 max-w-[58ch] text-[0.9375rem] leading-7 text-muted-foreground">
            {copy.subtitle}
          </p>
        </div>
        <Button
          asChild
          size="lg"
          variant="outline"
          className="shrink-0 bg-transparent"
        >
          <Link href="/pricing/features">
            {copy.detailsLabel}
            <ArrowRight aria-hidden className="size-4" />
          </Link>
        </Button>
      </div>

      <PlanFeatureTable
        caption="Where the plans differ"
        sections={[
          { key: "differences", title: "Differences", features: differences },
        ]}
      />

      <div className="mt-6 space-y-5">
        {groups.map((group) => (
          <section
            key={group.id}
            aria-labelledby={`plan-features-${group.id}`}
            className="rounded-lg border bg-card p-6 [box-shadow:var(--dk-shadow-card)]"
          >
            <div className="mb-5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b pb-4">
              <h3
                id={`plan-features-${group.id}`}
                className="text-lg font-medium"
              >
                {group.title}
              </h3>
              <p className="text-sm text-muted-foreground">
                {group.availability}
              </p>
            </div>
            <ul className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
              {group.sections
                .flatMap((section) => section.features)
                .filter((feature) => !differences.includes(feature))
                .map((feature) => (
                  <li key={feature.key} className="flex items-start gap-3">
                    <Check
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-primary"
                      weight="bold"
                    />
                    <span className="min-w-0 text-sm">
                      <span className="block font-medium">{feature.name}</span>
                      <span className="block text-muted-foreground">
                        {feature.short}
                      </span>
                    </span>
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
};

export default PricingDetailedFeatures;
