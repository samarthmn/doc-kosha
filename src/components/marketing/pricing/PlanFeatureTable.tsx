import React from "react";
import { ArrowSquareOut, Check, Minus } from "@phosphor-icons/react/ssr";
import { PLAN_CATALOG } from "@/modules/billing/plans";
import { PLAN_IDS } from "@/modules/billing/types";
import {
  isInEveryPlan,
  type PlanFeature,
  type PlanFeatureSection,
  type PlanValue,
} from "./planFeatures";

const PlanValueText: React.FC<{ value: PlanValue }> = ({ value }) => {
  if (!value.included) {
    return (
      <span className="inline-flex text-muted-foreground">
        <Minus aria-hidden className="size-4" />
        <span className="sr-only">Not included</span>
      </span>
    );
  }
  return (
    <span className="inline-flex flex-col gap-0.5">
      {value.text ? (
        <span className="font-medium text-foreground">{value.text}</span>
      ) : (
        <span className="inline-flex text-primary">
          <Check aria-hidden className="size-4" weight="bold" />
          <span className="sr-only">Included</span>
        </span>
      )}
      {value.detail ? (
        <span className="text-xs leading-5 text-muted-foreground">
          {value.detail}
        </span>
      ) : null}
    </span>
  );
};

const FeatureText: React.FC<{ feature: PlanFeature; detailed: boolean }> = ({
  feature,
  detailed,
}) => (
  <>
    <span className="block font-medium text-foreground">{feature.name}</span>
    <span className="mt-1 block max-w-[62ch] leading-6 font-normal text-muted-foreground">
      {detailed ? feature.description : feature.short}
    </span>
  </>
);

const DocsLink: React.FC<{ feature: PlanFeature }> = ({ feature }) =>
  feature.docsHref ? (
    <a
      href={feature.docsHref}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-1 inline-flex min-h-8 items-center gap-1.5 rounded-sm text-sm font-normal text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    >
      Read the guide
      <span className="sr-only">
        {`: ${feature.name} (opens in a new tab)`}
      </span>
      <ArrowSquareOut aria-hidden className="size-3.5" />
    </a>
  ) : null;

interface PlanFeatureTableProps {
  /** Names the table for screen readers. */
  caption: string;
  sections: readonly PlanFeatureSection[];
  /** True: descriptions and links to the docs. False: a few words each. */
  detailed?: boolean;
}

/** A comparison table from the `md` width up, one card per feature below it. */
const PlanFeatureTable: React.FC<PlanFeatureTableProps> = ({
  caption,
  sections,
  detailed = false,
}) => {
  const showTitles = sections.length > 1;
  return (
    <>
      <div className="hidden overflow-hidden rounded-lg border border-border bg-card [box-shadow:var(--dk-shadow-card)] md:block">
        <table className="w-full table-fixed border-collapse text-left text-sm">
          <caption className="sr-only">{caption}</caption>
          <colgroup>
            <col className="w-[40%] lg:w-[48%]" />
            {PLAN_IDS.map((planId) => (
              <col key={planId} />
            ))}
          </colgroup>
          <thead>
            <tr className="border-b border-border/70 bg-muted/40">
              <th scope="col" className="px-5 py-4 font-medium">
                Feature
              </th>
              {PLAN_IDS.map((planId) => (
                <th key={planId} scope="col" className="px-3 py-4 font-medium">
                  {PLAN_CATALOG[planId].name}
                </th>
              ))}
            </tr>
          </thead>
          {sections.map((section) => (
            <tbody
              key={section.key}
              className="border-b border-border/70 last:border-b-0"
            >
              {showTitles ? (
                <tr className="border-b border-border/60 bg-muted/20">
                  <th
                    scope="rowgroup"
                    colSpan={PLAN_IDS.length + 1}
                    className="px-5 py-3 text-base font-medium"
                  >
                    {section.title}
                  </th>
                </tr>
              ) : null}
              {section.features.map((feature) => (
                <tr
                  key={feature.key}
                  className="border-b border-border/60 last:border-b-0"
                >
                  <th scope="row" className="px-5 py-4 align-top font-normal">
                    <FeatureText feature={feature} detailed={detailed} />
                    {detailed ? <DocsLink feature={feature} /> : null}
                  </th>
                  {PLAN_IDS.map((planId) => (
                    <td
                      key={planId}
                      className="px-3 py-4 align-top break-words"
                    >
                      <PlanValueText value={feature.values[planId]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>

      <div className="space-y-8 md:hidden">
        {sections.map((section) => (
          <div key={section.key}>
            {showTitles ? (
              <h3 className="mb-4 text-lg font-medium">{section.title}</h3>
            ) : null}
            <ul className="space-y-3">
              {section.features.map((feature) => (
                <li
                  key={feature.key}
                  className="rounded-lg border border-border bg-card p-5 text-sm"
                >
                  <FeatureText feature={feature} detailed={detailed} />
                  {isInEveryPlan(feature) ? (
                    <p className="mt-3 flex items-center gap-2 text-foreground">
                      <Check
                        aria-hidden
                        className="size-4 shrink-0 text-primary"
                        weight="bold"
                      />
                      Included in every plan
                    </p>
                  ) : (
                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-border/60 pt-3">
                      {PLAN_IDS.map((planId) => (
                        <div key={planId} className="min-w-0">
                          <dt className="text-xs text-muted-foreground">
                            {PLAN_CATALOG[planId].name}
                          </dt>
                          <dd className="mt-1 break-words">
                            <PlanValueText value={feature.values[planId]} />
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {detailed ? <DocsLink feature={feature} /> : null}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </>
  );
};

export default PlanFeatureTable;
