import type { Metadata } from "next";
import Link from "next/link";
import Script from "next/script";
import MarketingShell from "@/components/marketing/MarketingShell";
import MarketingHero from "@/components/marketing/MarketingHero";
import MarketingContainer from "@/components/marketing/layout/MarketingContainer";
import MarketingSection from "@/components/marketing/layout/MarketingSection";
import PlanFeatureTable from "@/components/marketing/pricing/PlanFeatureTable";
import PricingCTABanner from "@/components/marketing/pricing/PricingCTABanner";
import {
  getPlanFeatureGroups,
  getTrialNotes,
} from "@/components/marketing/pricing/planFeatures";
import { Button } from "@/components/ui/button";
import pricingCopy from "@/content/pricing.json";
import {
  buildBreadcrumbListJsonLd,
  buildWebPageJsonLd,
} from "@/modules/seo/jsonLd";
import { getOfferedPaidFeatures } from "../offeredPaidFeatures";

// The server switches decide what is listed, so the page is never prerendered.
export const dynamic = "force-dynamic";

const pagePath = "/pricing/features";
const pageTitle = "Everything in Each Plan | DocKosha";
const copy = pricingCopy.featuresPage;

export const metadata: Metadata = {
  title: { absolute: pageTitle },
  description: copy.subtitle,
  alternates: { canonical: pagePath },
  openGraph: {
    type: "website",
    title: pageTitle,
    description: copy.subtitle,
    url: pagePath,
  },
  twitter: {
    card: "summary_large_image",
    title: pageTitle,
    description: copy.subtitle,
  },
};

const PlanFeaturesPage: React.FC = () => {
  const offered = getOfferedPaidFeatures();
  const groups = getPlanFeatureGroups(offered);
  const hasAi = groups.some((group) => group.id === "ai");

  return (
    <MarketingShell>
      <Script
        id="plan-features-webpage-jsonld"
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(
            buildWebPageJsonLd({
              path: pagePath,
              title: pageTitle,
              description: copy.subtitle,
            }),
          ),
        }}
      />
      <Script
        id="plan-features-breadcrumb-jsonld"
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(
            buildBreadcrumbListJsonLd([
              { name: "Home", path: "/" },
              { name: "Pricing", path: "/pricing" },
              { name: copy.title, path: pagePath },
            ]),
          ),
        }}
      />
      <MarketingHero
        badge={copy.badge}
        title={copy.title}
        subtitle={copy.subtitle}
      >
        <nav aria-label="On this page" className="flex flex-wrap gap-3">
          {groups.length > 1
            ? groups.map((group) => (
                <Button
                  key={group.id}
                  asChild
                  size="lg"
                  variant="outline"
                  className="bg-background/50"
                >
                  <a href={`#${group.id}`}>{group.title}</a>
                </Button>
              ))
            : null}
          <Button asChild size="lg" variant="ghost">
            <Link href="/pricing">See the prices</Link>
          </Button>
        </nav>
      </MarketingHero>

      <MarketingSection className="pt-0 sm:pt-0 lg:pt-0">
        <MarketingContainer className="space-y-20">
          {groups.map((group) => (
            <section
              key={group.id}
              id={group.id}
              aria-labelledby={`${group.id}-title`}
              className="scroll-mt-24"
            >
              <div className="mb-8">
                <p className="text-sm text-primary">{group.availability}</p>
                <h2
                  id={`${group.id}-title`}
                  className="mt-2 text-3xl font-medium tracking-[-0.03em] md:text-4xl"
                >
                  {group.title}
                </h2>
                <p className="mt-4 max-w-[62ch] text-[0.9375rem] leading-7 text-muted-foreground">
                  {group.intro}
                </p>
              </div>
              <PlanFeatureTable
                caption={`${group.title} in each plan`}
                sections={group.sections}
                detailed
              />
            </section>
          ))}
        </MarketingContainer>
      </MarketingSection>

      <MarketingSection variant="muted">
        <MarketingContainer className="grid gap-12 md:grid-cols-2">
          <div>
            <h2 className="text-2xl font-medium tracking-[-0.02em]">
              What the free trial includes
            </h2>
            <ul className="mt-5 list-disc space-y-3 pl-5 text-[0.9375rem] leading-7 text-muted-foreground marker:text-primary">
              {getTrialNotes(offered).map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
          {hasAi ? (
            <div>
              <h2 className="text-2xl font-medium tracking-[-0.02em]">
                Good to know about DocKosha AI
              </h2>
              <ul className="mt-5 list-disc space-y-3 pl-5 text-[0.9375rem] leading-7 text-muted-foreground marker:text-primary">
                {pricingCopy.featuresPage.aiNotes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </MarketingContainer>
      </MarketingSection>

      <MarketingSection>
        <MarketingContainer>
          <PricingCTABanner />
        </MarketingContainer>
      </MarketingSection>
    </MarketingShell>
  );
};

export default PlanFeaturesPage;
