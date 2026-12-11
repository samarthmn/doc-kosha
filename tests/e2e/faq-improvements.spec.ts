import { expect, test, type Page } from "@playwright/test";
import { seedDeniedAnalyticsConsentCookie } from "./helpers/cookies";
import { blockExternalRequests, readJsonLdById } from "./helpers/marketing";

const questions = "main details:visible";
const headings = "main section:has(details) h2:visible";
const errors: string[] = [];

const search = (page: Page) => page.getByLabel("What would you like to know?");

test.describe("FAQ improvements @cloud", () => {
  test.beforeEach(async ({ page, context }) => {
    errors.length = 0;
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
  });

  test("results update right away", async ({ page }) => {
    await search(page).fill("trial");
    await expect(page.locator(questions)).toHaveCount(1, { timeout: 100 });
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
