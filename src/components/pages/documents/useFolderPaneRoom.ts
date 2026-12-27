import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useExtensionPanel } from "@/extensions/panel";

/** The folder pane, its gap, and a table with all its columns. */
const PANE_AND_TABLE_WIDTH = 1000;

/**
 * Whether the folder pane fits beside the table while an add-on's panel stands
 * at the side of the page. Always true without a panel, so the screen width
 * alone decides then. Put the ref on the element that holds pane and table.
 */
export const useFolderPaneRoom = (): {
  layoutRef: RefObject<HTMLDivElement | null>;
  hasRoom: boolean;
} => {
  const isPanelBeside = useExtensionPanel().dock === "side";
  const layoutRef = useRef<HTMLDivElement>(null);
  const [isWideEnough, setIsWideEnough] = useState<boolean>(false);

  useLayoutEffect(() => {
    const layout = layoutRef.current;
    if (!isPanelBeside || !layout) return;
    const measure = (): void =>
      setIsWideEnough(layout.clientWidth >= PANE_AND_TABLE_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [isPanelBeside]);

  return { layoutRef, hasRoom: !isPanelBeside || isWideEnough };
};
