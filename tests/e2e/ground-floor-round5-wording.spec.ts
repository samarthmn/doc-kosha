import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

// Sprint 3 (DK-70), fix round 5, the owner's decisions 4 and 5: the approved
// trial words on the pricing page, and "one open-source edition of
// DocKosha" in place of "one public application source edition" on the FAQ,
// the facts page and the open-source blog post.

const NEW_PHRASE = "one open-source edition of DocKosha";
const OLD_PHRASE = "public application source edition";
const TRIAL_NOTE = "Included during the Essential free trial";
const PAIRED = existsSync(
  path.join(process.cwd(), ".premium", "dockosha-addon.json"),
);

test.describe("Ground floor: round 5 public wording @ground-floor", () => {
  test("the pricing page in Core lists no paid feature, so it shows no trial words", async ({
    page,
  }) => {
    // The approved words ("Included during the Essential free trial") show
    // under a paid feature only when the add-on reports it installed; the
    // unit test tests/unit/paid-feature-trial-note.test.ts pins them, and the
    // run with the add-on linked shows them on the page.
    test.skip(PAIRED, "the add-on is linked; the paired test covers it");
    await page.goto("/pricing");
    await expect(page.getByText("Start free trial").first()).toBeVisible({
      timeout: 30_000,
    });
    expect(await page.content()).not.toContain(
      "Included during the Essential free trial",
    );
  });

  test("with the add-on linked, the pricing page shows the trial words under Audit log export on Essential only", async ({
    page,
  }) => {
    // The owner test script's section 1 check (doc-kosha-private b292bdf):
    // Essential shows the note under "Audit log export", Plus and Max list
    // it with no note, and Free does not list it.
    test.skip(!PAIRED, "needs the add-on linked (pnpm premium:link)");
    await page.goto("/pricing");
    await expect(page.getByText("Start free trial").first()).toBeVisible({
      timeout: 30_000,
    });
    const facts: string[] = [];
    for (const plan of ["Free", "Essential", "Plus", "Max"]) {
      const card = page.locator('[data-slot="card"]').filter({
        has: page
          .locator('[data-slot="card-title"]')
          .getByText(plan, { exact: true }),
      });
      await expect(card, `one ${plan} card`).toHaveCount(1);
      const item = card.locator("li").filter({ hasText: "Audit log export" });
      if (plan === "Free") {
        await expect(item, "Free does not list export").toHaveCount(0);
        facts.push("Free: not listed");
        continue;
      }
      await expect(item, `${plan} lists export`).toHaveCount(1);
      await expect(item).toBeVisible();
      const text = (await item.innerText()).replace(/\s+/g, " ").trim();
      facts.push(`${plan}: "${text}"`);
      if (plan === "Essential") {
        await expect(item.getByText(TRIAL_NOTE, { exact: true })).toBeVisible();
        await card.screenshot({
          path: test.info().outputPath("pricing-essential-card.png"),
        });
      } else {
        expect(text, `${plan} shows no trial note`).not.toContain(TRIAL_NOTE);
      }
    }
    console.log(
      `[fact] item 4 pricing page, add-on linked: ${facts.join("; ")}`,
    );
  });

  for (const route of [
    "/faq",
    "/dockosha-facts",
    "/blog/dockosha-open-source",
  ]) {
    test(`${route} uses the new open-source phrase and not the old one`, async ({
      page,
    }) => {
      const response = await page.goto(route);
      expect(response?.status()).toBe(200);
      const html = await page.content();
      // The FAQ answer can sit in a closed disclosure, so the page source is
      // checked as well as the visible text.
      expect(html).toContain(NEW_PHRASE);
      expect(html).not.toContain(OLD_PHRASE);
      const text = await page.locator("body").innerText();
      expect(text).not.toContain(OLD_PHRASE);
      if (route !== "/faq") {
        await expect(page.getByText(NEW_PHRASE).first()).toBeVisible();
      }
    });
  }
});
