/**
 * The top loading bar's markup. nprogress finds the bar by `[role="bar"]`,
 * which is not an ARIA role, so the decorative bar is hidden from assistive
 * technology (axe `aria-roles`). The spinner is off, so it is left out.
 */
export const TOP_LOADER_TEMPLATE =
  '<div class="bar" role="bar" aria-hidden="true"><div class="peg"></div></div>';
