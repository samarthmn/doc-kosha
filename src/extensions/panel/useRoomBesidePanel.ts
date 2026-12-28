import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useExtensionPanel } from "./index";

/**
 * Whether two columns that need `minWidth` px fit while an add-on's panel
 * stands at the side of the page. Always true without a panel, so the screen
 * width alone decides then. Put the ref on the element that holds both.
 */
export const useRoomBesidePanel = <Layout extends HTMLElement>(
  minWidth: number,
): {
  layoutRef: RefObject<Layout | null>;
  hasRoom: boolean;
} => {
  const isPanelBeside = useExtensionPanel().dock === "side";
  const layoutRef = useRef<Layout>(null);
  const [isWideEnough, setIsWideEnough] = useState<boolean>(false);

  useLayoutEffect(() => {
    const layout = layoutRef.current;
    if (!isPanelBeside || !layout) return;
    const measure = (): void => setIsWideEnough(layout.clientWidth >= minWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [isPanelBeside, minWidth]);

  return { layoutRef, hasRoom: !isPanelBeside || isWideEnough };
};
