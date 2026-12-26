import "server-only";

import type {
  DocumentProcessingProvider,
  PageImages,
  PercentRegion,
} from "@dockosha/provider-interface";

import { pageBatchProblem } from "@/modules/documents/server/permittedRendition";
import type { RedactionArea } from "@/modules/documents/server/redaction";

// Which pages lose a whole picture. The engine cannot cut a piece out of a
// picture: a region that touches one removes all of it. The engine lists the
// pictures of a page with the box around each, in the same percent of the
// displayed page as a region. A page it cannot answer for counts as touched,
// so a person is asked once too often and never too rarely.

export type PageImagesProvider = Pick<
  DocumentProcessingProvider,
  "capabilities" | "pageImages"
>;

/** Percent of a page: the engine and this check round differently. */
const TOLERANCE = 0.01;

const isApart = (area: PercentRegion, picture: PercentRegion): boolean =>
  area.left + area.width <= picture.left - TOLERANCE ||
  picture.left + picture.width <= area.left - TOLERANCE ||
  area.top + area.height <= picture.top - TOLERANCE ||
  picture.top + picture.height <= area.top - TOLERANCE;

const mayTouchPicture = (
  page: PageImages | undefined,
  areas: readonly RedactionArea[],
): boolean => {
  if (!page) return true;
  // A page that could not be read lists no pictures. When only the visibility
  // is unclear, the page was read and its pictures are listed.
  if (page.failure !== null && page.reason !== "visibility_unclear") {
    return true;
  }
  // Pictures a reader does not see are counted, without their place.
  if (page.leftOutImages > 0) return true;
  return page.images.some((picture) =>
    areas.some((area) => !isApart(area, picture.percent)),
  );
};

/** The zero-based pages, in order, where a region may touch a picture. */
export const findPicturePages = async (
  provider: PageImagesProvider,
  pdf: Uint8Array,
  regions: readonly RedactionArea[],
  remainingTimeMs: () => number,
): Promise<number[]> => {
  const areasByPage = new Map<number, RedactionArea[]>();
  for (const region of regions) {
    const areas = areasByPage.get(region.pageIndex) ?? [];
    areas.push(region);
    areasByPage.set(region.pageIndex, areas);
  }
  const allPages = [...areasByPage.keys()].sort((a, b) => a - b);
  if (!provider.capabilities.has("page_images") || !provider.pageImages) {
    return allPages;
  }

  const touched = new Set<number>();
  const pending = [allPages];
  while (pending.length > 0) {
    const pageIndexes = pending.shift() as number[];
    const timeoutMs = remainingTimeMs();
    const result =
      timeoutMs > 0
        ? await provider.pageImages(pdf, { pageIndexes, timeoutMs })
        : null;
    if (result?.ok) {
      const byIndex = new Map(
        result.pages.map((page) => [page.pageIndex, page]),
      );
      for (const pageIndex of pageIndexes) {
        const areas = areasByPage.get(pageIndex) ?? [];
        if (mayTouchPicture(byIndex.get(pageIndex), areas)) {
          touched.add(pageIndex);
        }
      }
      continue;
    }
    // Too many pictures for one answer: ask for fewer pages.
    if (pageIndexes.length > 1 && pageBatchProblem(result) === "over_limit") {
      const half = Math.ceil(pageIndexes.length / 2);
      pending.unshift(pageIndexes.slice(0, half), pageIndexes.slice(half));
      continue;
    }
    for (const pageIndex of pageIndexes) touched.add(pageIndex);
  }
  return allPages.filter((pageIndex) => touched.has(pageIndex));
};
