import fs from "node:fs";
import path from "node:path";

import axe from "axe-core";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AdminDashboard, type AdminDashboardProps } from "@/components/admin/AdminDashboard";

const SAMPLE_HEALTH: NonNullable<AdminDashboardProps["initialHealth"]> = {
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

const SAMPLE_JOBS: NonNullable<AdminDashboardProps["initialJobsData"]> = {
  jobs: [
    {
      id: "00000000-0000-4000-8000-000000000001",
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
      id: "00000000-0000-4000-8000-000000000001",
      status: "published",
      category: "cs_fundamentals",
      domain: "os",
      concept_id: "virtual-memory",
      current_revision: "00000000-0000-4000-8000-000000000001",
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

async function runAxeOnMarkup(markup: string, title = "xcura Admin") {
  const dom = new JSDOM(
    `<!DOCTYPE html><html lang="en"><head><title>${title}</title></head><body>${markup}</body></html>`,
    { pretendToBeVisual: true, url: "http://127.0.0.1:3000/admin" },
  );

  // JSDOM cannot compute canvas-based color contrast; full contrast is verified in Playwright Chromium (tests/e2e/m5-admin.spec.ts).
  const results = await axe.run(dom.window.document.documentElement as unknown as Element, {
    rules: {
      "color-contrast": { enabled: false },
    },
  });

  dom.window.close();
  return results;
}

describe("M5c — Admin Dashboard UI & axe-core accessibility (U01, O01)", () => {
  it("passes axe-core on unauthenticated owner sign-in gate", async () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminDashboard, { initialAuthState: "unauthenticated" }),
    );
    expect(html).toContain("Owner Sign In Required");
    const results = await runAxeOnMarkup(html, "xcura Admin — Sign In");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("passes axe-core on 403 non-owner access denied view", async () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminDashboard, { initialAuthState: "forbidden" }),
    );
    expect(html).toContain("403 — Owner Role Required");
    const results = await runAxeOnMarkup(html, "xcura Admin — Forbidden");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("passes axe-core on authenticated owner dashboard and renders reserve, capability evidence, unknown quota/cost, and controls", async () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminDashboard, {
        initialAuthState: "owner",
        initialHealth: SAMPLE_HEALTH,
        initialJobsData: SAMPLE_JOBS,
      }),
    );

    expect(html).toContain("System Health &amp; Pause Control");
    expect(html).toContain("Reserve by Bucket &amp; Daily Caps");
    expect(html).toContain("Provider Health &amp; Quota / Cost");
    expect(html).toContain("Capability Evidence");
    expect(html).toContain("auth_mode=cli_oauth");
    expect(html).toContain("unknown");
    expect(html).toContain("Pause Generation");
    expect(html).toContain("Enqueue Brief");
    expect(html).toContain("Validate &amp; Import Artifact");
    expect(html).toContain("Page Tables and TLB Misses");
    expect(html).toContain("Withdraw");

    const results = await runAxeOnMarkup(html, "xcura Admin — Dashboard");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("defines responsive admin layout styles with overflow-safe tables in globals.css", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");
    expect(css).toContain(".admin-grid");
    expect(css).toContain(".admin-table-wrap");
    expect(css).toContain("overflow-x: auto");
  });
});
