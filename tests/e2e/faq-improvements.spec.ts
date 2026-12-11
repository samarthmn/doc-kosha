import { expect, test, type Page } from "@playwright/test";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import { blockExternalRequests, readJsonLdById } from "./helpers/marketing";

const questions = "main details:visible";
const headings = "main section:has(details) h2:visible";
const errors: string[] = [];

const copyButtons = (page: Page) =>
  page.getByRole("button", { name: /^Copy link: / });
const selfHostId = "can-i-self-host-dockosha-today";

const search = (page: Page) => page.getByLabel("What would you like to know?");

test.describe("FAQ improvements @cloud", () => {
  test.beforeEach(async ({ page, context }) => {
    errors.length = 0;
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await seedDeniedAnalyticsConsentCookie(context);
    await blockExternalRequests(page);
    await page.goto("/faq");
  });

  test.afterEach(() => {
    expect(errors).toEqual([]);
  });

  test("search narrows the list and keeps rows collapsed", async ({ page }) => {
    await search(page).fill("self-host");
    await expect(page.locator(questions)).toHaveCount(1);
    await expect(page.locator(headings)).toHaveText([
      "Open source and self-hosting",
    ]);
    await expect(page.locator(questions)).not.toHaveAttribute("open", "");
  });

  test("curly apostrophes match straight ones", async ({ page }) => {
    await search(page).fill("what's");
    await expect(page.locator(questions)).toHaveCount(1);
    await expect(page.locator(questions)).toContainText(
      "What’s the difference between a secure link and a data room?",
    );
  });

  test("no results shows the message and clearing restores everything", async ({
    page,
  }) => {
    await search(page).fill("zzzz");
    await expect(page.locator(questions)).toHaveCount(0);
    const message = page.getByText("We couldn't find an answer for");
    await expect(message).toContainText("zzzz");
    await expect(message.getByRole("link")).toHaveAttribute("href", "/contact");
    await search(page).fill("");
    await expect(page.locator(questions)).toHaveCount(16);
    await expect(page.locator(headings)).toHaveCount(4);
  });

  test("typed markup is shown as text, never as HTML", async ({ page }) => {
    await search(page).fill("<b>x</b>");
    await expect(
      page.getByText("We couldn't find an answer for"),
    ).toContainText("“<b>x</b>”");
    await expect(page.locator("main b")).toHaveCount(0);
  });

  test("screen-reader status reports the result count", async ({ page }) => {
    const status = page.getByRole("status");
    await expect(status).toHaveText("");
    await search(page).fill("trial");
    await expect(status).toHaveText("1 question matches.");
    await search(page).fill("watermark");
    await expect(status).toHaveText("4 questions match.");
    await search(page).fill("zzzz");
    await expect(status).toHaveText("No questions match.");
    await search(page).fill("");
    await expect(status).toHaveText("Showing all 16 questions.");
  });

  test("hidden questions stay in the page and structured data", async ({
    page,
  }) => {
    await search(page).fill("zzzz");
    const jsonLd = await readJsonLdById<{ mainEntity: unknown[] }>(
      page,
      "faq-jsonld",
    );
    expect(jsonLd.mainEntity).toHaveLength(16);
    await expect(page.locator("main details")).toHaveCount(16);
  });

  test("typed text is cut at 100 characters", async ({ page }) => {
    await search(page).fill("x".repeat(300));
    await expect(search(page)).toHaveValue("x".repeat(100));
  });

  test("typed text never leaves the browser", async ({ page }) => {
    const seen: string[] = [];
    page.on("request", (request) => {
      seen.push(request.url(), request.postData() ?? "");
    });
    await search(page).fill("zzqxprobe");
    await expect(page.getByRole("status")).toHaveText("No questions match.");
    await page.waitForTimeout(500);
    expect(seen.filter((entry) => entry.includes("zzqxprobe"))).toEqual([]);
    expect(page.url()).toMatch(/\/faq$/);
    const stored = await page.evaluate(
      () =>
        document.cookie +
        JSON.stringify(localStorage) +
        JSON.stringify(sessionStorage),
    );
    expect(stored).not.toContain("zzqxprobe");
  });

  test("results update right away", async ({ page }) => {
    await search(page).fill("trial");
    await expect(page.locator(questions)).toHaveCount(1, { timeout: 100 });
  });

  test("every question has a named copy button and a distinct id", async ({
    page,
  }) => {
    await expect(copyButtons(page)).toHaveCount(16);
    const ids = await page
      .locator("main details")
      .evaluateAll((nodes) => nodes.map((node) => node.id));
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(16);
    const box = await copyButtons(page).first().boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  for (const startOpen of [false, true]) {
    test(`copy button copies the link and leaves the row alone (${startOpen ? "open" : "closed"})`, async ({
      page,
    }) => {
      const row = page.locator(`#${selfHostId}`);
      if (startOpen) await row.locator("summary").click();
      await expect(row).toHaveJSProperty("open", startOpen);
      await page
        .getByRole("button", {
          name: "Copy link: Can I self-host DocKosha today?",
        })
        .click();
      await expect(
        page.getByRole("alert").filter({ hasText: "Link copied" }),
      ).toBeVisible();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toBe(`${new URL(page.url()).origin}/faq#${selfHostId}`);
      await expect(row).toHaveJSProperty("open", startOpen);
    });
  }

  test("a copied link opens its row below the header", async ({ context }) => {
    const second = await context.newPage();
    await second.goto(`/faq#${selfHostId}`);
    const row = second.locator(`#${selfHostId}`);
    await expect(row).toHaveJSProperty("open", true);
    const top = await row.evaluate((node) => node.getBoundingClientRect().top);
    const headerBottom = await second
      .locator("header")
      .first()
      .evaluate((node) => node.getBoundingClientRect().bottom);
    expect(top).toBeGreaterThanOrEqual(headerBottom - 1);
    await expect(row).toBeInViewport();
    await second.close();
  });

  for (const hash of ["does-not-exist", "%E0%A4%A"]) {
    test(`unknown or broken link #${hash} does nothing`, async ({ page }) => {
      await page.goto(`/faq#${hash}`);
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await expect(page.locator("main details[open]")).toHaveCount(0);
    });
  }

  test("changing the hash, back and forward open the matching row", async ({
    page,
  }) => {
    const open = (id: string) => page.locator(`#${id}`);
    await page.evaluate(() => {
      location.hash = "#do-you-offer-a-trial";
    });
    await expect(open("do-you-offer-a-trial")).toHaveJSProperty("open", true);
    await expect(open("do-you-offer-a-trial")).toBeInViewport();
    await page.evaluate(() => {
      location.hash = "#how-do-watermarked-downloads-work";
    });
    await expect(open("how-do-watermarked-downloads-work")).toHaveJSProperty(
      "open",
      true,
    );
    await expect(open("how-do-watermarked-downloads-work")).toBeInViewport();
    await page.goBack();
    await expect(page).toHaveURL(/#do-you-offer-a-trial$/);
    await expect(open("do-you-offer-a-trial")).toHaveJSProperty("open", true);
    await expect(open("do-you-offer-a-trial")).toBeInViewport();
    await page.goForward();
    await expect(page).toHaveURL(/#how-do-watermarked-downloads-work$/);
    await expect(open("how-do-watermarked-downloads-work")).toHaveJSProperty(
      "open",
      true,
    );
    await expect(open("how-do-watermarked-downloads-work")).toBeInViewport();
  });

  test("following a link clears a search that hides the question", async ({
    page,
  }) => {
    await search(page).fill("zzzz");
    await expect(page.locator(questions)).toHaveCount(0);
    await page.evaluate(() => {
      location.hash = "#do-you-offer-a-trial";
    });
    await expect(search(page)).toHaveValue("");
    await expect(page.locator(questions)).toHaveCount(16);
    const row = page.locator("#do-you-offer-a-trial");
    await expect(row).toHaveJSProperty("open", true);
    await expect(row).toBeInViewport();
  });

  test("a blocked clipboard shows the failure toast and leaves the row alone", async ({
    page,
  }) => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    });
    await copyButtons(page).first().click();
    await expect(
      page.getByRole("alert").filter({
        hasText: "Couldn't copy the link. Your browser blocked it.",
      }),
    ).toBeVisible();
    await expect(page.locator("main details").first()).toHaveJSProperty(
      "open",
      false,
    );
  });

  test("keyboard reaches the copy button, shows focus and Enter copies", async ({
    page,
  }) => {
    const row = page.locator(`#${selfHostId}`);
    await row.locator("summary").focus();
    await page.keyboard.press("Tab");
    const button = page.getByRole("button", {
      name: "Copy link: Can I self-host DocKosha today?",
    });
    await expect(button).toBeFocused();
    const outline = await button.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        style: style.outlineStyle,
        width: parseFloat(style.outlineWidth),
      };
    });
    expect(outline.style).not.toBe("none");
    expect(outline.width).toBeGreaterThan(0);
    await expect
      .poll(() => button.evaluate((node) => getComputedStyle(node).opacity))
      .toBe("1");
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("alert").filter({ hasText: "Link copied" }),
    ).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
      new RegExp(`/faq#${selfHostId}$`),
    );
  });

  test("without JavaScript questions still open and search is hidden", async ({
    browser,
  }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto("/faq");
    await expect(page.locator(questions)).toHaveCount(16);
    await expect(search(page)).toBeHidden();
    const first = page.locator("main details").first();
    await first.locator("summary").click();
    await expect(first.locator("summary + div")).toBeVisible();
    await context.close();
  });
});
