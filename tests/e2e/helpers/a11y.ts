import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** The axe rules for WCAG 2.1 levels A and AA (2.0 rules included). */
const WCAG_21_A_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] as const;

// axe names a node by one selector per frame, and a list of selectors for a
// node inside a shadow root.
const describeTarget = (target: unknown): string =>
  Array.isArray(target)
    ? target.map(describeTarget).join(" >> ")
    : String(target);

/**
 * Runs axe with the WCAG 2.1 A and AA rules on the page as it is now and
 * fails with one line per finding: the rule id and the element it found.
 */
export const expectNoA11yViolations = async (
  page: Page,
  label: string,
): Promise<void> => {
  const results = await new AxeBuilder({ page })
    .withTags([...WCAG_21_A_AA_TAGS])
    .analyze();
  const findings = results.violations.flatMap((violation) =>
    violation.nodes.map(
      (node) =>
        `${violation.id} at ${describeTarget(node.target)}: ${violation.help}`,
    ),
  );
  expect(findings, `Accessibility findings on ${label}`).toEqual([]);
};
