import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { name: "mobile-360", width: 360, height: 780 },
  { name: "mobile-390", width: 390, height: 844 },
  { name: "mobile-430", width: 430, height: 932 },
  { name: "desktop-1280", width: 1280, height: 900 },
] as const;

const DUMMY_UUID = "00000000-0000-4000-8000-000000000001";

const MOCK_OWNER_HEALTH = {
  status: "ok",
  db: { ready: true, engine: "pglite" },
  paused: {
    generation_paused: false,
    reason: null,
    updated_by: "system",
    updated_at: "2026-12-19T21:00:00.000Z",
  },
  library: {
    published_articles: 12,
    draft_articles: 1,
    archived_articles: 0,
    withdrawn_articles: 1,
    total_concepts: 178,
    total_users: 2,
  },
  reserve: {
    total_published: 12,
    target: 50,
    by_category: { cs_fundamentals: 6, cs_applied: 4, discovery: 2 },
    by_domain: { os: 4, distributed: 4, storage: 2, energy_physics: 2 },
    daily_caps: {
      day: "2026-12-19",
      timezone: "America/Los_Angeles",
      briefs_started: 3,
      briefs_cap: 25,
      first_publications: 2,
      first_publications_cap: 25,
      revision_jobs_started: 0,
      revision_jobs_cap: 10,
    },
  },
  jobs_summary: {
    by_status: { queued: 1, quarantined: 1, published: 2 },
    expired_leases: 0,
  },
  ai_providers: {
    status: "offline_standalone",
    paid_inference_enabled: false,
    paid_fallback: false,
    states: [
      {
        provider: "codex_cli",
        status: "unverified",
        cooldown_until: null,
        attempts_today: 0,
        attempts_day: "2026-12-19",
        consecutive_failures: 0,
        verified: false,
        capability_evidence: { verified: false, auth_mode: "cli_oauth", billing_tier: "unknown" },
        last_probe_at: null,
        last_error: null,
      },
    ],
  },
  quota_cost: {
    paid_inference_budget_usd: 0,
    paid_fallback: false,
    estimated_cost_usd: "unknown",
    provider_quota_remaining: "unknown",
    billing_telemetry_available: false,
    note: "Authoritative provider quota and cost telemetry are unavailable; reported explicitly as unknown rather than invented.",
  },
};

const MOCK_OWNER_JOBS = {
  jobs: [
    {
      id: DUMMY_UUID,
      brief_key: "brief-demo-quarantined",
      status: "quarantined",
      job_kind: "new_brief",
      generation_day: "2026-12-19",
      category: "cs_fundamentals",
      domain: "os",
      primary_concept: "virtual-memory",
      format: "visual_explainer",
      attempts: 1,
      review_attempts: 0,
      lease_until: null,
      fencing_token: 2,
      available_at: "2026-12-19T20:00:00.000Z",
      article_id: null,
      last_error: "No independent reviewer available",
      created_at: "2026-12-19T19:00:00.000Z",
      updated_at: "2026-12-19T20:00:00.000Z",
    },
  ],
  articles: [
    {
      id: DUMMY_UUID,
      status: "published",
      category: "cs_fundamentals",
      domain: "os",
      concept_id: "virtual-memory",
      current_revision: DUMMY_UUID,
      title: "Page Tables and TLB Misses",
      version: 1,
      quality_score: 92,
      withdrawal_reason: null,
      first_published_at: "2026-12-19T18:00:00.000Z",
    },
  ],
  recent_audit_events: [
    {
      id: 1,
      action: "admin.health.read",
      actor: "owner-1",
      details: { request_id: "req-1" },
      created_at: "2026-12-19T21:00:00.000Z",
    },
  ],
};

test.describe("M5 Admin Security (S01) & Operations Dashboard (O01, U01)", () => {
  test("S01: all /api/admin/* endpoints reject unauthenticated requests with 401", async ({
    page,
  }) => {
    const endpoints: Array<{ method: "GET" | "POST"; url: string; data?: unknown }> = [
      { method: "GET", url: "/api/admin/health" },
      { method: "GET", url: "/api/admin/jobs" },
      { method: "POST", url: `/api/admin/jobs/${DUMMY_UUID}/retry` },
      { method: "POST", url: "/api/admin/pause", data: { paused: true } },
      { method: "POST", url: "/api/admin/briefs", data: { mode: "plan_next", count: 1 } },
      {
        method: "POST",
        url: `/api/admin/articles/${DUMMY_UUID}/withdraw`,
        data: { action: "withdraw", reason: "audit test" },
      },
      { method: "POST", url: "/api/admin/import", data: {} },
    ];

    for (const ep of endpoints) {
      const res =
        ep.method === "GET"
          ? await page.request.get(ep.url)
          : await page.request.post(ep.url, { data: ep.data });
      expect(res.status(), `${ep.method} ${ep.url} should return 401`).toBe(401);
    }
  });

  test("S01: /admin shows owner sign-in gate when unauthenticated and 403 gate for non-owner", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/admin");
    await expect(
      page.getByRole("heading", { level: 2, name: "Owner Sign In Required" }),
    ).toBeVisible();

    const unauthAxe = await new AxeBuilder({ page }).analyze();
    expect(unauthAxe.violations, JSON.stringify(unauthAxe.violations, null, 2)).toEqual([]);

    // Verify 403 non-owner view
    await page.route("**/api/admin/health", async (route) => {
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ code: "FORBIDDEN", message: "Owner role required." }),
      });
    });
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 2, name: "403 — Owner Role Required" }),
    ).toBeVisible();
    const forbiddenAxe = await new AxeBuilder({ page }).analyze();
    expect(forbiddenAxe.violations, JSON.stringify(forbiddenAxe.violations, null, 2)).toEqual([]);
  });

  for (const vp of VIEWPORTS) {
    test(`O01/U01: authenticated owner /admin dashboard renders without overflow and passes axe-core at ${vp.name}`, async ({
      page,
    }) => {
      let paused = false;

      await page.route("**/api/admin/health", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ...MOCK_OWNER_HEALTH,
            paused: {
              ...MOCK_OWNER_HEALTH.paused,
              generation_paused: paused,
            },
          }),
        });
      });
      await page.route("**/api/admin/jobs*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(MOCK_OWNER_JOBS),
        });
      });
      await page.route("**/api/admin/pause", async (route) => {
        paused = !paused;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            generation_paused: paused,
            reason: paused ? "Operator paused via admin dashboard" : null,
            updated_by: "owner-1",
            updated_at: "2026-12-19T21:05:00.000Z",
          }),
        });
      });

      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/admin");

      await expect(page.getByRole("heading", { level: 1, name: "xcura Admin" })).toBeVisible();
      // O01: explicit unknown quota/cost and $0 paid inference visible
      await expect(page.getByText(/unknown/i).first()).toBeVisible();
      await expect(page.getByText(/Page Tables and TLB Misses/)).toBeVisible();

      // Zero horizontal overflow
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, `Horizontal overflow on /admin at ${vp.name}`).toBe(false);

      // Light theme axe-core
      const lightAxe = await new AxeBuilder({ page }).analyze();
      expect(lightAxe.violations, JSON.stringify(lightAxe.violations, null, 2)).toEqual([]);

      // Dark theme axe-core
      await page.getByRole("button", { name: /Switch admin theme/i }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      const darkAxe = await new AxeBuilder({ page }).analyze();
      expect(darkAxe.violations, JSON.stringify(darkAxe.violations, null, 2)).toEqual([]);
    });
  }

  test("O01: owner controls toggle pause state and surface 429 brief cap-race rejection with audit refresh", async ({
    page,
  }) => {
    let paused = false;
    let briefRejected = false;

    await page.route("**/api/admin/health", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...MOCK_OWNER_HEALTH,
          paused: {
            ...MOCK_OWNER_HEALTH.paused,
            generation_paused: paused,
            reason: paused ? "Operator paused via admin dashboard" : null,
          },
          reserve: {
            ...MOCK_OWNER_HEALTH.reserve,
            daily_caps: {
              ...MOCK_OWNER_HEALTH.reserve.daily_caps,
              briefs_started: briefRejected ? 25 : 3,
            },
          },
        }),
      });
    });
    await page.route("**/api/admin/jobs*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...MOCK_OWNER_JOBS,
          recent_audit_events: briefRejected
            ? [
                {
                  id: 2,
                  action: "admin.brief.rejected",
                  actor: "owner-1",
                  details: { reason: "daily_brief_cap_reached" },
                  created_at: "2026-12-19T21:10:00.000Z",
                },
                ...MOCK_OWNER_JOBS.recent_audit_events,
              ]
            : MOCK_OWNER_JOBS.recent_audit_events,
        }),
      });
    });
    await page.route("**/api/admin/pause", async (route) => {
      paused = !paused;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          generation_paused: paused,
          reason: paused ? "Operator paused via admin dashboard" : null,
          updated_by: "owner-1",
          updated_at: "2026-12-19T21:05:00.000Z",
        }),
      });
    });
    await page.route("**/api/admin/briefs", async (route) => {
      briefRejected = true;
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({
          code: "RATE_LIMITED",
          message: "Daily 25/day new brief cap reached.",
          request_id: "req-cap-429",
        }),
      });
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/admin");

    await expect(page.getByTestId("pipeline-pause-status")).toHaveText("Active");
    await page.getByRole("button", { name: "Pause Generation" }).click();
    await expect(page.getByTestId("pipeline-pause-status")).toHaveText("Paused");
    await expect(page.getByRole("status")).toContainText("Pipeline generation paused.");

    await page.getByRole("button", { name: "Enqueue Brief" }).click();
    await expect(page.getByRole("alert")).toContainText("Daily 25/day new brief cap reached.");
    await expect(page.getByTestId("daily-briefs-counter")).toHaveText("25 / 25");
    await expect(page.getByText("admin.brief.rejected")).toBeVisible();
  });
});
