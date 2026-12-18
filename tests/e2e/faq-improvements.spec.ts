import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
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

  // A fresh page load of /faq#hash, watched by the console collector. Going
  // through about:blank stops Playwright treating it as a hash-only navigation.
  const loadWithHash = async (page: Page, hash: string) => {
    await page.goto("about:blank");
    await page.goto(`/faq#${hash}`);
  };

  // Typing only works once React has hydrated, so a search that narrows the
  // list is the signal that the page is ready.
  const waitForHydration = async (page: Page) => {
    await expect(async () => {
      await search(page).fill("zzzz");
      await expect(page.locator(questions)).toHaveCount(0, { timeout: 500 });
    }).toPass();
    await search(page).fill("");
    await expect(page.locator(questions)).toHaveCount(16);
  };

  test("a copied link opens its row below the header", async ({ page }) => {
    await loadWithHash(page, selfHostId);
    const row = page.locator(`#${selfHostId}`);
    await expect(row).toHaveJSProperty("open", true);
    const top = await row.evaluate((node) => node.getBoundingClientRect().top);
    const headerBottom = await page
      .locator("header")
      .first()
      .evaluate((node) => node.getBoundingClientRect().bottom);
    expect(top).toBeGreaterThanOrEqual(headerBottom - 1);
    await expect(row).toBeInViewport();
  });

  for (const hash of ["does-not-exist", "%E0%A4%A"]) {
    test(`unknown or broken link #${hash} does nothing`, async ({ page }) => {
      await loadWithHash(page, hash);
      await waitForHydration(page);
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

  test("framing text is friendly and the meta description is unchanged", async ({
    page,
  }) => {
    const main = page.locator("main");
    await expect(main).toContainText(
      "Have a question about DocKosha? Search below or browse by topic. You'll find answers on sharing, data rooms, analytics and privacy.",
    );
    await expect(main).toContainText(
      "Want to run DocKosha yourself? Start with the self-hosting guide, or look through the DocKosha and DocYantra code on GitHub.",
    );
    await expect(
      main.getByRole("link", { name: "self-hosting guide", exact: true }),
    ).toHaveAttribute("href", "/self-hosting");
    await expect(
      main.getByRole("link", { name: "DocKosha", exact: true }),
    ).toHaveAttribute("href", "https://github.com/samarthmn/doc-kosha");
    await expect(
      main.getByRole("link", { name: "DocYantra", exact: true }),
    ).toHaveAttribute("href", "https://github.com/samarthmn/doc-yantra");
    await expect(
      main.getByRole("heading", { name: "Still have questions?" }),
    ).toBeVisible();
    await expect(main).toContainText(
      "If your answer isn't here, send us a message. Tell us what you're trying to do and we'll get back to you.",
    );
    await expect(
      main.getByRole("link", { name: "Send us a message" }),
    ).toHaveAttribute("href", "/contact");
    await expect(main).not.toContainText("Please chat to our friendly team");
    await expect(main).not.toContainText("Get in touch");
    await expect(main).not.toContainText("Quick answers about secure");

    const meta =
      "Quick answers about secure document sharing, virtual data rooms, analytics, and privacy.";
    await expect(page).toHaveTitle("FAQ | DocKosha");
    await expect(page.locator('meta[name="description"]')).toHaveAttribute(
      "content",
      meta,
    );
    await expect(
      page.locator('meta[property="og:description"]'),
    ).toHaveAttribute("content", meta);
    await expect(
      page.locator('meta[name="twitter:description"]'),
    ).toHaveAttribute("content", meta);
  });
});

const backToTopPages = [
  { name: "FAQ", path: "/faq", text: "main details" },
  {
    name: "blog post",
    path: "/blog/dockosha-free-forever-data-room-plan",
    text: "main .prose",
  },
];

const backToTop = (page: Page) =>
  page.locator('button[aria-label="Back to top"]');

const scrollToY = (page: Page, y: number | "end") =>
  page.evaluate((target) => {
    const top =
      target === "end"
        ? document.documentElement.scrollHeight
        : window.innerHeight + target;
    window.scrollTo({ top, behavior: "instant" });
  }, y);

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

const overlaps = (
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

test.describe("Back to top @cloud", () => {
  const problems: string[] = [];

  test.beforeEach(async ({ page }) => {
    problems.length = 0;
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(message.text());
    });
    page.on("pageerror", (error) => problems.push(error.message));
    await blockExternalRequests(page);
  });

  test.afterEach(() => {
    expect(problems).toEqual([]);
  });

  for (const target of backToTopPages) {
    test.describe(target.name, () => {
      test.beforeEach(async ({ page }) => {
        await page.goto(target.path);
      });

      test("shows only after scrolling past one screen", async ({ page }) => {
        const button = backToTop(page);
        await expect(button).toBeHidden();
        await scrollToY(page, 200);
        await expect(button).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Back to top" }),
        ).toHaveCount(1);
        await page.evaluate(() =>
          window.scrollTo({
            top: window.innerHeight - 50,
            behavior: "instant",
          }),
        );
        await expect(button).toBeHidden();
      });

      test("cannot take focus while hidden, Shift+Tab from the footer reaches it when visible", async ({
        page,
      }) => {
        const hiddenFocus = await page.evaluate(() => {
          const el = document.querySelector<HTMLElement>(
            'button[aria-label="Back to top"]',
          );
          el?.focus();
          return document.activeElement === el;
        });
        expect(hiddenFocus).toBe(false);

        for (let step = 0; step < 150; step += 1) {
          await page.keyboard.press("Tab");
          const bad = await page.evaluate(() => {
            const el = document.activeElement;
            return (
              el?.getAttribute("aria-label") === "Back to top" &&
              getComputedStyle(el).visibility === "hidden"
            );
          });
          expect(bad).toBe(false);
        }

        await page.evaluate(() => window.scrollTo(0, 0));
        await page.locator("footer a").first().focus();
        await expect(backToTop(page)).toBeVisible();
        await page.keyboard.press("Shift+Tab");
        await expect(backToTop(page)).toBeFocused();
        const outline = await backToTop(page).evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            style: style.outlineStyle,
            width: parseFloat(style.outlineWidth),
          };
        });
        expect(outline.style).not.toBe("none");
        expect(outline.width).toBeGreaterThan(0);
      });

      for (const key of ["Enter", "Space"]) {
        test(`${key} scrolls to the top and focuses the logo link`, async ({
          page,
        }) => {
          await scrollToY(page, 200);
          await expect(backToTop(page)).toBeVisible();
          await backToTop(page).focus();
          await page.keyboard.press(key);
          await expect.poll(() => scrollY(page)).toBe(0);
          const focused = await page.evaluate(() => ({
            isFirstHeaderLink:
              document.activeElement === document.querySelector("header a"),
            href: document.activeElement?.getAttribute("href"),
          }));
          expect(focused.isFirstHeaderLink).toBe(true);
          expect(focused.href).toBe("/");
        });
      }

      test("reduced motion jumps at once with no fade", async ({ page }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await scrollToY(page, 200);
        await expect(backToTop(page)).toBeVisible();
        const duration = await backToTop(page).evaluate(
          (node) => getComputedStyle(node).transitionDuration,
        );
        expect(duration).toBe("0s");
        await backToTop(page).click();
        expect(await scrollY(page)).toBe(0);
      });

      for (const viewport of [
        { width: 320, height: 640 },
        { width: 1440, height: 900 },
      ]) {
        test(`does not overlap the cookie banner or footer links at ${viewport.width}px`, async ({
          page,
        }) => {
          await page.setViewportSize(viewport);
          const banner = page
            .getByRole("heading", { name: "Privacy Preferences" })
            .locator("xpath=ancestor::div[contains(@class,'fixed')][1]");
          await expect(
            page.getByRole("heading", { name: "Privacy Preferences" }),
          ).toBeVisible({ timeout: 5000 });
          await scrollToY(page, "end");
          await expect(backToTop(page)).toBeVisible();
          const box = (await backToTop(page).boundingBox())!;
          const bannerBox = (await banner.boundingBox())!;
          expect(overlaps(box, bannerBox), "banner").toBe(false);
          const links = await page.locator("footer a").evaluateAll((nodes) =>
            nodes.map((node) => {
              const rect = node.getBoundingClientRect();
              return {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
              };
            }),
          );
          expect(links.length).toBeGreaterThan(0);
          for (const link of links) {
            expect(overlaps(box, link), JSON.stringify(link)).toBe(false);
          }
          if (viewport.width === 1440) {
            const column = await page
              .locator(target.text)
              .first()
              .boundingBox();
            expect(box.x + box.width).toBeLessThan(column!.x);
          }
        });
      }

      test("JavaScript off: the button is not visible", async ({ browser }) => {
        const context = await browser.newContext({ javaScriptEnabled: false });
        const noJs = await context.newPage();
        await noJs.goto(target.path);
        await expect(backToTop(noJs)).toBeHidden();
        await context.close();
      });
    });
  }

  test("a very tall screen never shows the button on /faq", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 5000 });
    await page.goto("/faq");
    await page.evaluate(() =>
      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: "instant",
      }),
    );
    await page.waitForTimeout(300);
    await expect(backToTop(page)).toBeHidden();
  });

  for (const path of ["/blog", "/pricing"]) {
    test(`${path} has no back-to-top, search or copy-link controls`, async ({
      page,
    }) => {
      await page.goto(path);
      await scrollToY(page, "end");
      await expect(
        page.getByRole("button", { name: "Back to top", includeHidden: true }),
      ).toHaveCount(0);
      await expect(page.getByLabel("What would you like to know?")).toHaveCount(
        0,
      );
      await expect(
        page.getByRole("button", { name: /^Copy link/, includeHidden: true }),
      ).toHaveCount(0);
    });
  }

  test("touch targets and width at 320px on /faq", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/faq");
    const input = await page
      .getByLabel("What would you like to know?")
      .boundingBox();
    expect(input!.height).toBeGreaterThanOrEqual(44);
    const copy = await page
      .getByRole("button", { name: /^Copy link: / })
      .first()
      .boundingBox();
    expect(copy!.width).toBeGreaterThanOrEqual(44);
    expect(copy!.height).toBeGreaterThanOrEqual(44);
    await scrollToY(page, 200);
    await expect(backToTop(page)).toBeVisible();
    const back = (await backToTop(page).boundingBox())!;
    expect(back.width).toBeGreaterThanOrEqual(44);
    expect(back.height).toBeGreaterThanOrEqual(44);
    const sideways = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(sideways).toBe(false);
  });
});

// Edge cases found during end-to-end testing of the sprint.
test.describe("FAQ edge cases @cloud", () => {
  const problems: string[] = [];

  test.beforeEach(async ({ page, context }) => {
    problems.length = 0;
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(message.text());
    });
    page.on("pageerror", (error) => problems.push(error.message));
    await seedDeniedAnalyticsConsentCookie(context);
    await blockExternalRequests(page);
  });

  test.afterEach(() => {
    expect(problems).toEqual([]);
  });

  // Typing only works once React has hydrated.
  const ready = async (page: Page) => {
    await expect(async () => {
      await search(page).fill("zzzz");
      await expect(page.locator(questions)).toHaveCount(0, { timeout: 500 });
    }).toPass();
    await search(page).fill("");
    await expect(page.locator(questions)).toHaveCount(16);
  };

  test("a long unbroken search at 320px causes no sideways scroll", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/faq");
    await ready(page);
    await search(page).fill("x".repeat(100));
    await expect(
      page.getByText("We couldn't find an answer for"),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      ),
    ).toBe(false);
  });

  test("Escape clears the search and restores every question", async ({
    page,
  }) => {
    await page.goto("/faq");
    await ready(page);
    await search(page).fill("zzzz");
    await expect(page.locator(questions)).toHaveCount(0);
    await search(page).press("Escape");
    await expect(search(page)).toHaveValue("");
    await expect(page.locator(questions)).toHaveCount(16);
    await expect(page.getByRole("status")).toHaveText(
      "Showing all 16 questions.",
    );
  });

  test("odd input is matched as plain words", async ({ page }) => {
    await page.goto("/faq");
    await ready(page);
    for (const [text, count] of [
      ["[", 0],
      ["\\", 0],
      ["😀", 0],
      ["مرحبا", 0],
      ["     ", 16],
      ["TRIAL", 1],
      ["  trial   ", 1],
    ] as const) {
      await search(page).fill(text);
      await expect(page.locator(questions), text).toHaveCount(count);
    }
  });

  test("hidden rows are skipped by Tab and keep their open state", async ({
    page,
  }) => {
    await page.goto("/faq");
    await ready(page);
    const trial = page.locator("#do-you-offer-a-trial");
    await trial.locator("summary").click();
    await expect(trial).toHaveJSProperty("open", true);
    await search(page).fill("self-host");
    await search(page).focus();
    await page.keyboard.press("Tab");
    await expect(page.locator(`#${selfHostId} summary`)).toBeFocused();
    await search(page).fill("");
    await expect(trial).toHaveJSProperty("open", true);
  });

  test("a missing clipboard API shows the failure toast", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
    });
    await page.goto("/faq");
    await ready(page);
    await copyButtons(page).first().click();
    await expect(
      page.getByRole("alert").filter({
        hasText: "Couldn't copy the link. Your browser blocked it.",
      }),
    ).toBeVisible();
  });

  test("a link with a query string opens its row and copies a clean link", async ({
    page,
  }) => {
    await page.goto("/faq?utm_source=newsletter#do-you-offer-a-trial");
    await expect(page.locator("#do-you-offer-a-trial")).toHaveJSProperty(
      "open",
      true,
    );
    await page
      .getByRole("button", { name: "Copy link: Do you offer a trial?" })
      .click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Link copied" }),
    ).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${new URL(page.url()).origin}/faq#do-you-offer-a-trial`,
    );
  });

  for (const viewport of [
    { width: 320, height: 640 },
    { width: 1440, height: 900 },
  ]) {
    for (const id of [
      "what-is-dockosha",
      "what-happens-when-i-upload-a-pptx-docx-xlsx-or-xlsm-file",
      "what-can-i-track-with-analytics",
    ]) {
      test(`link #${id} at ${viewport.width}px opens below the header`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        await page.goto(`/faq#${id}`);
        const row = page.locator(`#${id}`);
        await expect(row).toHaveJSProperty("open", true);
        const headerBottom = await page
          .locator("header")
          .first()
          .evaluate((node) => node.getBoundingClientRect().bottom);
        await expect
          .poll(() => row.evaluate((node) => node.getBoundingClientRect().top))
          .toBeGreaterThanOrEqual(headerBottom - 1);
        await expect(row.locator("summary")).toBeInViewport({ ratio: 1 });
      });
    }
  }

  test("/faq loads with no layout shift", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __cls: number };
      w.__cls = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as unknown as {
          value: number;
          hadRecentInput: boolean;
        }[]) {
          if (!entry.hadRecentInput) w.__cls += entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await page.goto("/faq");
    await ready(page);
    const cls = await page.evaluate(
      () => (window as unknown as { __cls: number }).__cls,
    );
    expect(cls).toBeLessThan(0.01);
  });

  test("keyboard back-to-top leaves a visible focus ring on the logo", async ({
    page,
  }) => {
    await page.goto("/faq");
    await scrollToY(page, 200);
    await expect(backToTop(page)).toBeVisible();
    await page.locator("footer a").first().focus();
    await page.keyboard.press("Shift+Tab");
    await expect(backToTop(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => scrollY(page)).toBe(0);
    const logo = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      return {
        focusVisible: el.matches(":focus-visible"),
        outline: getComputedStyle(el).outlineStyle,
      };
    });
    expect(logo.focusVisible).toBe(true);
    expect(logo.outline).not.toBe("none");
    await expect(backToTop(page)).toBeHidden();
  });

  test("every published blog post has the back-to-top button", async ({
    page,
  }) => {
    const dir = path.join(process.cwd(), "src/content/blog");
    const slugs = readdirSync(dir)
      .filter((file) => file.endsWith(".md"))
      .map(
        (file) =>
          /^slug:\s*"([^"]+)"/m.exec(
            readFileSync(path.join(dir, file), "utf8"),
          )?.[1] ?? file.replace(/\.md$/, ""),
      );
    expect(slugs.length).toBeGreaterThan(0);
    for (const slug of slugs) {
      const response = await page.goto(`/blog/${slug}`);
      expect(response?.status(), slug).toBe(200);
      await expect(async () => {
        await scrollToY(page, 300);
        await expect(backToTop(page)).toBeVisible({ timeout: 500 });
      }, slug).toPass();
    }
  });

  // BUG (Breaky, sprint E2E): following the same #question link again after a
  // search hid that question fires no hashchange, so the row stays hidden.
  test.fixme("following the current #question link again after a search shows it", async ({
    page,
  }) => {
    await page.goto("/faq#do-you-offer-a-trial");
    const row = page.locator("#do-you-offer-a-trial");
    await expect(row).toHaveJSProperty("open", true);
    await search(page).fill("watermark");
    await expect(row).toBeHidden();
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/faq#do-you-offer-a-trial";
      document.body.append(link);
      link.click();
      link.remove();
    });
    await expect(search(page)).toHaveValue("");
    await expect(row).toBeVisible();
    await expect(row).toBeInViewport();
  });

  // BUG (Breaky, sprint E2E): from 375px to 1279px wide the back-to-top
  // button floats over body text on /faq and blog posts. The plan only
  // accepted this at 320px phones; the spec says it never covers page text.
  for (const width of [768, 1024]) {
    for (const target of backToTopPages) {
      test.fixme(`back-to-top never covers text at ${width}px on ${target.name}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(target.path);
        const max = await page.evaluate(
          () => document.documentElement.scrollHeight - window.innerHeight,
        );
        const start = await page.evaluate(() => window.innerHeight + 1);
        for (let y = start; y <= max; y += 150) {
          await page.evaluate(
            (top) => window.scrollTo({ top, behavior: "instant" }),
            y,
          );
          await expect(backToTop(page)).toBeVisible();
          const box = (await backToTop(page).boundingBox())!;
          const hits = await page.evaluate((b) => {
            const found: string[] = [];
            for (const el of document.querySelectorAll(
              "main p, main li, main h2, main h3, main summary span",
            )) {
              for (const r of el.getClientRects()) {
                if (
                  b.x < r.right &&
                  r.left < b.x + b.width &&
                  b.y < r.bottom &&
                  r.top < b.y + b.height
                )
                  found.push((el.textContent ?? "").trim().slice(0, 40));
              }
            }
            return found;
          }, box);
          expect(hits, `scrollY ${y}`).toEqual([]);
        }
      });
    }
  }
});
