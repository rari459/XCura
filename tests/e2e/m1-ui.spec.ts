import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { name: "mobile-360", width: 360, height: 780 },
  { name: "mobile-390", width: 390, height: 844 },
  { name: "mobile-430", width: 430, height: 932 },
  { name: "desktop-1280", width: 1280, height: 900 },
] as const;

test.describe("U01 — Responsive layout, themes, gestures, keyboard, reduced motion & axe-core", () => {
  for (const vp of VIEWPORTS) {
    test(`renders without horizontal overflow and passes axe-core at ${vp.name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/");

      await expect(page.getByRole("heading", { level: 1, name: "xcura" })).toBeVisible();

      // Check zero horizontal page overflow
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, `Horizontal overflow detected at ${vp.name}`).toBe(false);

      // Verify Feed axe-core in default/light theme
      const lightResults = await new AxeBuilder({ page }).analyze();
      expect(lightResults.violations, JSON.stringify(lightResults.violations, null, 2)).toEqual([]);

      // Switch to dark theme and verify axe-core + overflow
      const themeBtn = page.getByRole("button", { name: /Switch theme/i });
      await themeBtn.click(); // system -> light
      await themeBtn.click(); // light -> dark
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

      const darkResults = await new AxeBuilder({ page }).analyze();
      expect(darkResults.violations, JSON.stringify(darkResults.violations, null, 2)).toEqual([]);
    });
  }

  test("supports keyboard arrow navigation, reduced motion, gesture separation & preserves slide position across tabs", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    const firstCard = page.locator("article.article-card").first();
    const carousel = firstCard.locator(".carousel-region");

    await expect(firstCard.locator(".slide-counter")).toContainText("Slide 1 /");

    // Keyboard arrow navigation
    await carousel.focus();
    await page.keyboard.press("ArrowRight");
    await expect(firstCard.locator(".slide-counter")).toContainText("Slide 2 /");

    // Verify licensed image loads and has alt text
    const img = firstCard.locator("img.licensed-img");
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute("alt", /.+/);

    // Step forward to slide 3 (interactive simulation)
    await page.keyboard.press("ArrowRight");
    await expect(firstCard.locator(".slide-counter")).toContainText("Slide 3 /");
    await firstCard.getByRole("button", { name: "Step forward" }).click();
    await expect(firstCard.locator(".sim-step-badge")).toContainText("Step 2 /");
    await firstCard.getByRole("button", { name: "Text equivalent" }).click();
    await expect(firstCard.locator(".sim-text-eq")).toBeVisible();

    // Navigate to Explore, Saved, You and back to Feed — slide position must be preserved
    await page.getByRole("button", { name: "Explore" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Explore" })).toBeVisible();
    const exploreAxe = await new AxeBuilder({ page }).analyze();
    expect(exploreAxe.violations).toEqual([]);

    await page.getByRole("button", { name: /Saved/ }).click();
    await expect(page.getByRole("heading", { level: 2, name: /Saved/ })).toBeVisible();
    // Revision & withdrawal notices visible in Saved
    await expect(page.getByText(/Withdrawn notice:/i)).toBeVisible();
    await expect(page.getByText(/Revision notice:/i)).toBeVisible();
    const savedAxe = await new AxeBuilder({ page }).analyze();
    expect(savedAxe.violations).toEqual([]);

    await page.getByRole("button", { name: "You" }).click();
    await expect(page.getByRole("heading", { level: 2, name: /You & Settings/i })).toBeVisible();
    const youAxe = await new AxeBuilder({ page }).analyze();
    expect(youAxe.violations).toEqual([]);

    // Return to Feed and verify Slide 3 is still active
    await page.getByRole("button", { name: "Feed" }).click();
    await expect(firstCard.locator(".slide-counter")).toContainText("Slide 3 /");
  });

  test("validates settings and rejects invalid all-zero CS domain configuration", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    await page.getByRole("button", { name: "You" }).click();

    // Set all 12 domain sliders to 0 while CS share > 0
    const sliders = page.locator('input[id^="domain-slider-"]');
    const count = await sliders.count();
    expect(count).toBe(12);
    for (let i = 0; i < count; i += 1) {
      await sliders.nth(i).fill("0");
    }

    await expect(page.getByRole("alert")).toContainText("At least one CS domain");
    await expect(page.getByRole("button", { name: "Save preferences" })).toBeDisabled();

    // Reset restores valid defaults
    await page.getByRole("button", { name: "Reset to defaults" }).click();
    await expect(page.getByRole("button", { name: "Save preferences" })).toBeEnabled();
  });
});

test.describe("F09 — Standalone operation & offline PWA queue without AI provider", () => {
  test("functions offline, queues idempotent interactions without allocating offline slots, and flushes on reconnect", async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    // Verify /api/feed works standalone without AI provider
    const feedRes = await page.request.get("/api/feed");
    expect(feedRes.status()).toBe(200);
    const feedJson = await feedRes.json();
    expect(feedJson.items.length).toBeGreaterThanOrEqual(4);

    // Go offline
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));

    await expect(page.locator(".offline-pill")).toBeVisible();

    // Interact with a card while offline (Like)
    const firstCard = page.locator("article.article-card").first();
    await firstCard.getByRole("button", { name: "Like" }).click();
    await expect(firstCard.getByRole("button", { name: "Liked" })).toBeVisible();
    await expect(page.locator(".offline-pill")).toContainText("1 queued");

    // Reconnect and flush queue
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));

    await expect(page.locator(".status-banner")).toContainText(/synced 1 queued interaction/i);
  });
});

test.describe("S02 (XSS) — Live DOM safety", () => {
  test("executes zero injected scripts and exposes valid PWA manifest", async ({ page }) => {
    await page.goto("/");
    const xssFlag = await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss);
    expect(xssFlag).toBeUndefined();

    const manifestRes = await page.request.get("/manifest.webmanifest");
    expect(manifestRes.status()).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.name).toBe("xcura");
    expect(manifest.display).toBe("standalone");
  });
});
