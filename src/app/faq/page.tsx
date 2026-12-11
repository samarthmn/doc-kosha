import type { Metadata } from "next";
import Link from "next/link";
import Script from "next/script";
import MarketingShell from "@/components/marketing/MarketingShell";
import MarketingHero from "@/components/marketing/MarketingHero";
import MarketingSection from "@/components/marketing/layout/MarketingSection";
import MarketingContainer from "@/components/marketing/layout/MarketingContainer";
import { Button } from "@/components/ui/button";
import BackToTopButton from "@/components/marketing/BackToTopButton";
import FaqExplorer from "@/components/marketing/FaqExplorer";
import faqCopy from "@/content/faq.json";

export const metadata: Metadata = {
  title: "FAQ",
  description: faqCopy.metaDescription,
  keywords: [
    "DocKosha FAQ",
    "secure document sharing",
    "virtual data room",
    "document watermarking",
    "document analytics",
  ],
  alternates: { canonical: "/faq" },
  openGraph: {
    type: "website",
    title: "DocKosha FAQ",
    description: faqCopy.metaDescription,
    url: "/faq",
  },
  twitter: {
    card: "summary_large_image",
    title: "DocKosha FAQ",
    description: faqCopy.metaDescription,
  },
};

const FaqPage: React.FC = () => {
  const faqJsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqCopy.sections.flatMap((section) =>
      section.items.map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: {
          "@type": "Answer",
          text: item.a,
        },
      })),
    ),
  } as const;

  return (
    <MarketingShell>
      <Script
        id="faq-jsonld"
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
      />

      <noscript>
        <style>{"[data-faq-js-only]{display:none!important}"}</style>
      </noscript>

      <MarketingHero
        badge={faqCopy.badge}
        title={faqCopy.title}
        subtitle={faqCopy.subtitle}
      />

      <section className="pb-24">
        <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
          <p className="mx-auto mb-8 max-w-3xl px-4 text-base leading-7 text-muted-foreground">
            Want to run DocKosha yourself? Start with the{" "}
            <Link
              className="text-primary underline underline-offset-4"
              href="/self-hosting"
            >
              self-hosting guide
            </Link>
            , or look through the{" "}
            <a
              className="text-primary underline underline-offset-4"
              href="https://github.com/samarthmn/doc-kosha"
            >
              DocKosha
            </a>{" "}
            and{" "}
            <a
              className="text-primary underline underline-offset-4"
              href="https://github.com/samarthmn/doc-yantra"
            >
              DocYantra
            </a>{" "}
            code on GitHub.
          </p>
          <FaqExplorer sections={faqCopy.sections} />
        </div>
      </section>

      <MarketingSection className="pt-10 pb-24">
        <MarketingContainer size="sm">
          <div className="mb-6 inline-flex size-9 items-center justify-center rounded-md border border-primary/20 bg-primary/5 text-primary">
            <svg
              className="h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
          </div>
          <h2 className="text-2xl font-semibold">Still have questions?</h2>
          <p className="mt-3 max-w-xl text-muted-foreground">
            If your answer isn&apos;t here, send us a message. Tell us what
            you&apos;re trying to do and we&apos;ll get back to you.
          </p>
          <div className="mt-8">
            <Button asChild size="lg">
              <Link href="/contact">Send us a message</Link>
            </Button>
          </div>
        </MarketingContainer>
      </MarketingSection>
      <BackToTopButton />
    </MarketingShell>
  );
};

export default FaqPage;
