import { expect, type Page } from "@playwright/test";

/** Marks the word TARGETWORD on the first page in the redaction studio. */
export const selectTargetText = async (page: Page): Promise<void> => {
  const layer = page.locator('[data-dk-text-layer="0"]');
  await expect(layer).toContainText("TARGETWORD", { timeout: 45_000 });
  const points = await layer.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const offset = node.textContent?.indexOf("TARGETWORD") ?? -1;
      if (offset < 0) continue;
      node.parentElement?.scrollIntoView({ block: "center", inline: "center" });
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + "TARGETWORD".length);
      const rect = range.getBoundingClientRect();
      return {
        x: rect.left + 1,
        y: rect.top + rect.height / 2,
        endX: rect.right - 1,
      };
    }
    throw new Error("Missing synthetic selection target");
  });
  await page.mouse.move(points.x, points.y);
  await page.mouse.down();
  await page.mouse.move(points.endX, points.y, { steps: 12 });
  await page.mouse.up();
  await page
    .getByRole("button", { name: "Add redaction", exact: true })
    .click();
  await expect(page.getByTestId("redaction-selection")).toHaveCount(1);
};
