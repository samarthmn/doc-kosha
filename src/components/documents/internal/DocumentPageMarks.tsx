"use client";

import React, { useEffect, useRef } from "react";
import type { PdfPageRequest } from "@/components/documents/pdf/engine/MozillaPdfViewer";
import {
  getAreaCssProperties,
  type PageArea,
} from "@/components/documents/pdf/geometry/pageAreas";

/**
 * Brings a mark into view when it does not show from the top of its page. The
 * viewer may still be on its way to that page, so this reckons with places in
 * the whole document and not with what shows now.
 */
const revealMark = (mark: HTMLElement): void => {
  const scroller = mark.closest<HTMLElement>(".dk-pdf-scroll");
  const page = mark.closest<HTMLElement>("[data-page-number]");
  if (!scroller || !page || scroller.clientHeight === 0) return;

  const view = scroller.getBoundingClientRect();
  const markBox = mark.getBoundingClientRect();
  const pageBox = page.getBoundingClientRect();
  const isInHeight = markBox.bottom - pageBox.top <= scroller.clientHeight;
  const isInWidth =
    markBox.left >= view.left &&
    markBox.right <= view.left + scroller.clientWidth;
  if (isInHeight && isInWidth) return;

  const top =
    scroller.scrollTop +
    (isInHeight
      ? pageBox.top - view.top
      : markBox.top -
        view.top -
        Math.max(0, (scroller.clientHeight - markBox.height) / 2));
  const left = isInWidth
    ? scroller.scrollLeft
    : scroller.scrollLeft + markBox.left - view.left - 16;
  scroller.scrollTo({ top, left });
};

type DocumentPageMarksProps = {
  /** The marks of this one page. */
  marks: readonly PageArea[];
  rotation: number;
  /** Set on the page that was asked for: its first mark comes into view. */
  revealFor: PdfPageRequest | null;
};

/** Marked places on one page. They let clicks and text selection through. */
export const DocumentPageMarks: React.FC<DocumentPageMarksProps> = ({
  marks,
  rotation,
  revealFor,
}) => {
  const firstMarkRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!revealFor) return;
    const reveal = (): void => {
      if (firstMarkRef.current) revealMark(firstMarkRef.current);
    };
    const frame = window.requestAnimationFrame(reveal);
    // Once more, when the page has its final size.
    const timer = window.setTimeout(reveal, 300);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [revealFor]);

  return (
    <>
      {marks.map((area, index) => (
        <div
          key={index}
          ref={index === 0 ? firstMarkRef : undefined}
          data-dk-page-mark=""
          aria-hidden="true"
          // The underline is darker than the tint, so a mark does not depend
          // on a pale colour alone.
          className="pointer-events-none rounded-[2px] border-b-2 border-[color-mix(in_oklab,var(--primary)_65%,black)] bg-primary/30"
          style={getAreaCssProperties(area, rotation)}
        />
      ))}
    </>
  );
};
