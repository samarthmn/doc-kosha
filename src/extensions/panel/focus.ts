/**
 * The focus around the panel: back to where it was when the panel closes, and
 * the same control and scroll positions when the panel moves to another place
 * of the page, which the browser forgets.
 */

/** Marks the panel's own element. */
export const PANEL_ATTRIBUTE = "data-extension-panel";

let opener: HTMLElement | null = null;

const hasFocus = (element: Element): boolean =>
  document.activeElement === element;

const isFocusFree = (): boolean =>
  document.activeElement === null || hasFocus(document.body);

/** Called when the panel is opened: the control that did it has the focus. */
export const rememberFocus = (): void => {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return;
  if (active.closest(`[${PANEL_ATTRIBUTE}]`)) return;
  opener = active;
};

/**
 * After the panel closed. It waits a frame: only then is the page wide again,
 * and a button that a narrow page hides is back. The opener can be gone with
 * its page; then the page itself takes the focus. A focus the person has put
 * elsewhere stays there.
 */
export const returnFocus = (): void => {
  const target = opener;
  opener = null;
  if (!target) return;
  window.requestAnimationFrame(() => {
    if (!isFocusFree()) return;
    if (target.isConnected) target.focus({ preventScroll: true });
    if (isFocusFree()) {
      document.getElementById("main-content")?.focus({ preventScroll: true });
    }
  });
};

type PanelMemory = {
  /** Puts focus and scroll positions back after the element was moved. */
  restore: () => void;
  stop: () => void;
};

export const rememberInside = (element: HTMLElement): PanelMemory => {
  const scrolled = new Map<Element, { top: number; left: number }>();
  let focused: HTMLElement | null = null;

  const onScroll = ({ target }: Event): void => {
    // A detached element has no scroll position to remember.
    if (!(target instanceof Element) || !target.isConnected) return;
    scrolled.set(target, { top: target.scrollTop, left: target.scrollLeft });
  };
  const onFocusIn = ({ target }: FocusEvent): void => {
    focused = target instanceof HTMLElement ? target : null;
  };
  const onFocusOut = ({ target }: FocusEvent): void => {
    // Taken out of the page with the panel, a control has not lost it.
    window.queueMicrotask(() => {
      if (
        focused === target &&
        focused?.isConnected &&
        document.hasFocus() &&
        !hasFocus(focused)
      ) {
        focused = null;
      }
    });
  };
  element.addEventListener("scroll", onScroll, true);
  element.addEventListener("focusin", onFocusIn);
  element.addEventListener("focusout", onFocusOut);

  return {
    restore: () => {
      for (const [scroller, { top, left }] of scrolled) {
        if (element.contains(scroller)) {
          scroller.scrollTo({ top, left, behavior: "instant" });
        } else scrolled.delete(scroller);
      }
      if (focused && element.contains(focused) && isFocusFree()) {
        focused.focus({ preventScroll: true });
      }
    },
    stop: () => {
      element.removeEventListener("scroll", onScroll, true);
      element.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("focusout", onFocusOut);
    },
  };
};
