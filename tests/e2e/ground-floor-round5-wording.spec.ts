import { expect, test } from "@playwright/test";

// Sprint 3 (DK-70), fix round 5, the owner's decisions 4 and 5: the approved
// trial words on the pricing page, and "one open-source edition of
// DocKosha" in place of "one public application source edition" on the FAQ,
// the facts page and the open-source blog post.

const NEW_PHRASE = "one open-source edition of DocKosha";
const OLD_PHRASE = "public application source edition";

test.describe("Ground floor: round 5 public wording @ground-floor", () => {
  test("the pricing page in Core lists no paid feature, so it shows no trial words", async ({
    page,
  }) => {
    // The approved words ("Included during the Essential free trial") show
    // under a paid feature only when the add-on reports it installed; the
    // unit test tests/unit/paid-feature-trial-note.test.ts pins them, and the
    // run with the add-on linked shows them on the page.
    await page.goto("/pricing");
    await expect(page.getByText("Start free trial").first()).toBeVisible({
      timeout: 30_000,
    });
    expect(await page.content()).not.toContain(
      "Included during the Essential free trial",
    );
  });

  for (const path of [
    "/faq",
    "/dockosha-facts",
    "/blog/dockosha-open-source",
  ]) {
    test(`${path} uses the new open-source phrase and not the old one`, async ({
      page,
    }) => {
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      const html = await page.content();
      // The FAQ answer can sit in a closed disclosure, so the page source is
      // checked as well as the visible text.
      expect(html).toContain(NEW_PHRASE);
      expect(html).not.toContain(OLD_PHRASE);
      const text = await page.locator("body").innerText();
      expect(text).not.toContain(OLD_PHRASE);
      if (path !== "/faq") {
        await expect(page.getByText(NEW_PHRASE).first()).toBeVisible();
      }
    });
  }
});
